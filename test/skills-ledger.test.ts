// Task 13 step 5: append-only ledger + tar.gz backups.
// All interaction happens under mkdtemp homes; nothing touches ~/.herald.

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendLedger,
  backupFileName,
  backupsDir,
  createBackup,
  fileBackupName,
  hashSkillMd,
  ledgerPath,
  listBackups,
  newLedgerId,
  readFileBackup,
  readLedger,
  removeFileBackup,
  restoreBackup,
  writeFileBackup,
} from "../src/skills/ledger";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-ledger-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ledger helpers", () => {
  test("newLedgerId has the l_<unix-ms>_<6 hex> shape", () => {
    expect(newLedgerId(12345)).toMatch(/^l_12345_[0-9a-f]{6}$/);
    expect(newLedgerId()).toMatch(/^l_\d+_[0-9a-f]{6}$/);
  });

  test("hashSkillMd returns the sha256 hex of the content", () => {
    expect(hashSkillMd("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
    expect(hashSkillMd(Buffer.from("abc"))).toBe(hashSkillMd("abc"));
    expect(hashSkillMd("")).toBe(createHash("sha256").update("").digest("hex"));
  });

  test("backupFileName replaces path separators with --", () => {
    expect(backupFileName("l_1_abcdef", "profile/foo")).toBe("l_1_abcdef-profile--foo.tar.gz");
    expect(backupFileName("l_1_abcdef", "project/p/foo")).toBe("l_1_abcdef-project--p--foo.tar.gz");
  });

  test("appendLedger + readLedger round trip with defaults, one-line summary and 0600 mode", () => {
    const home = makeTempHome();
    const before = hashSkillMd("before");
    const entry = appendLedger(home, {
      actor: "agent",
      action: "patch",
      skillId: "profile/alpha",
      taskId: "t-1",
      proposalId: "prop-9",
      backup: ".backups/x.tar.gz",
      beforeHash: before,
      afterHash: hashSkillMd("after"),
      summary: "line one\nline\ttwo\n\nline three",
    });
    expect(entry.id).toMatch(/^l_\d+_[0-9a-f]{6}$/);
    expect(entry.ts).toBe(Math.floor(entry.ts)); // unix seconds
    expect(Math.abs(entry.ts * 1000 - Date.now())).toBeLessThan(10_000);
    expect(entry.summary).toBe("line one line two line three");

    const file = ledgerPath(home);
    expect(file).toBe(join(home, "skills", ".ledger.jsonl"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "skills")).mode & 0o777).toBe(0o700);
    const raw = readFileSync(file, "utf8");
    expect(raw.endsWith("\n")).toBe(true);

    const { entries, corruptLines } = readLedger(home);
    expect(corruptLines).toBe(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual(entry);
    expect(entries[0]?.backup).toBe(".backups/x.tar.gz");

    // An explicit id and ts are kept verbatim; readLedger sorts by ts.
    appendLedger(home, { id: "l_custom", ts: 50, actor: "user", action: "create", skillId: "profile/beta", summary: "made" });
    appendLedger(home, { id: "l_custom2", ts: 10, actor: "curator", action: "archive", skillId: "profile/gamma", summary: "old" });
    const sorted = readLedger(home);
    expect(sorted.entries.map((entry2) => entry2.id)).toEqual(["l_custom2", "l_custom", entry.id]);
    expect(sorted.corruptLines).toBe(0);
  });

  test("readLedger skips and counts corrupt lines and never throws", () => {
    const home = makeTempHome();
    expect(readLedger(home)).toEqual({ entries: [], corruptLines: 0 });
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    writeFileSync(
      ledgerPath(home),
      [
        JSON.stringify({ id: "l_a", ts: 1, actor: "agent", action: "create", skillId: "profile/x", summary: "ok" }),
        "{not json",
        '{"id":"l_b"}',
        "",
        JSON.stringify({ id: "l_b", ts: 2, actor: "robot", action: "create", skillId: "profile/x", summary: "bad actor" }),
        JSON.stringify({ id: "l_c", ts: 3, actor: "user", action: "explode", skillId: "profile/x", summary: "bad action" }),
        "   ",
      ].join("\n") + "\n",
    );
    const { entries, corruptLines } = readLedger(home);
    expect(corruptLines).toBe(4);
    expect(entries.map((entry) => entry.id)).toEqual(["l_a"]);
  });
});

describe("backups", () => {
  test("listBackups is empty when the dir is missing and lists sorted names after a backup", () => {
    const home = makeTempHome();
    expect(listBackups(home)).toEqual([]);

    const skillDir = join(home, "skill-a");
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: skill-a\ndescription: Use when backing up skill a.\n---\nBody.\n");
    const ledgerId = newLedgerId(42);
    const backup = createBackup(home, "profile/skill-a", skillDir, ledgerId);
    expect(backup).toBe(`.backups/${backupFileName(ledgerId, "profile/skill-a")}`);
    expect(statSync(backupsDir(home)).mode & 0o777).toBe(0o700);
    expect(listBackups(home)).toEqual([backupFileName(ledgerId, "profile/skill-a")]);
    expect(existsSync(join(home, "skills", backup))).toBe(true);
  });

  test("backup + restore round trip restores the original tree byte-identically", () => {
    const home = makeTempHome();
    const skillDir = join(home, "skill-roundtrip");
    mkdirSync(join(skillDir, "references"), { recursive: true, mode: 0o700 });
    const skillMd = "---\nname: skill-roundtrip\ndescription: Use when testing the backup round trip.\n---\nBody.\n";
    const notes = "notes content\nwith two lines\n";
    writeFileSync(join(skillDir, "SKILL.md"), skillMd);
    writeFileSync(join(skillDir, "references", "notes.md"), notes);

    const ledgerId = newLedgerId(7);
    const backup = createBackup(home, "profile/skill-roundtrip", skillDir, ledgerId);

    // Damage the skill dir: overwrite, delete and add files.
    writeFileSync(join(skillDir, "SKILL.md"), "destroyed");
    rmSync(join(skillDir, "references"), { recursive: true, force: true });
    writeFileSync(join(skillDir, "extra.txt"), "junk");

    restoreBackup(home, backup, skillDir);

    const relativeFiles = ["SKILL.md", "references/notes.md"];
    expect(relativeFiles.every((file) => existsSync(join(skillDir, file)))).toBe(true);
    expect(existsSync(join(skillDir, "extra.txt"))).toBe(false);
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe(skillMd);
    expect(readFileSync(join(skillDir, "references", "notes.md"), "utf8")).toBe(notes);
    expect(readdirSync(join(skillDir, "references")).sort()).toEqual(["notes.md"]);
  });

  test("restoreBackup accepts the .backups/-prefixed form and refuses escaping paths", () => {
    const home = makeTempHome();
    const skillDir = join(home, "skill-x");
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), "content");
    const backup = createBackup(home, "profile/skill-x", skillDir, newLedgerId(1));
    writeFileSync(join(skillDir, "SKILL.md"), "changed");

    // The createBackup return value works directly as the backup argument.
    restoreBackup(home, backup, skillDir);
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("content");

    expect(() => restoreBackup(home, "../x.tar.gz", skillDir)).toThrow();
    expect(() => restoreBackup(home, "/etc/hostname", skillDir)).toThrow();
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("content");
  });
});

// Task 30: a memory fact file is ONE file, so its snapshot is a JSON record
// (content + the path it restores to) next to the tar.gz skill snapshots.
describe("single-file backups (memory consolidate)", () => {
  const record = {
    version: 1 as const,
    kind: "memory_consolidate",
    skillId: "memory/user",
    target: "/hub/user.md",
    label: "user.md",
    content: "<!-- note -->\n- old fact\n",
  };

  test("fileBackupName keeps the ledger id and replaces / with --", () => {
    expect(fileBackupName("l_1_abcdef", "memory/user")).toBe("l_1_abcdef-memory--user.json");
    expect(fileBackupName("l_1_abcdef", "memory/project/web")).toBe("l_1_abcdef-memory--project--web.json");
  });

  test("writeFileBackup stores the record as 0600 JSON under .backups; readFileBackup reads both name forms; listBackups lists it", () => {
    const home = makeTempHome();
    const backup = writeFileBackup(home, "memory/user", "l_7_abcdef", record);
    expect(backup).toBe(".backups/l_7_abcdef-memory--user.json");
    const file = join(home, "skills", ".backups", "l_7_abcdef-memory--user.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileBackup(home, backup)).toEqual(record);
    expect(readFileBackup(home, "l_7_abcdef-memory--user.json")).toEqual(record);
    expect(listBackups(home)).toEqual(["l_7_abcdef-memory--user.json"]);
    expect(readdirSync(join(home, "skills", ".backups")).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  test("readFileBackup refuses a missing backup, an escaping path and a file that is not a file backup", () => {
    const home = makeTempHome();
    expect(() => readFileBackup(home, ".backups/none.json")).toThrow("backup not found");
    expect(() => readFileBackup(home, "../x.json")).toThrow();
    mkdirSync(join(home, "skills", ".backups"), { recursive: true });
    const file = join(home, "skills", ".backups", "l_7_abcdef-memory--user.json");
    writeFileSync(file, "not json");
    expect(() => readFileBackup(home, ".backups/l_7_abcdef-memory--user.json")).toThrow("not a file backup");
    writeFileSync(file, JSON.stringify({ version: 2 }));
    expect(() => readFileBackup(home, ".backups/l_7_abcdef-memory--user.json")).toThrow("not a file backup");
    writeFileSync(file, JSON.stringify({ ...record, content: 5 }));
    expect(() => readFileBackup(home, ".backups/l_7_abcdef-memory--user.json")).toThrow("not a file backup");
  });

  test("removeFileBackup deletes the backup and tolerates one that is already gone", () => {
    const home = makeTempHome();
    const backup = writeFileBackup(home, "memory/user", "l_7_abcdef", record);
    removeFileBackup(home, backup);
    expect(existsSync(join(home, "skills", ".backups", "l_7_abcdef-memory--user.json"))).toBe(false);
    expect(() => removeFileBackup(home, backup)).not.toThrow();
  });

  test("appendLedger + readLedger round trip the memory_consolidate action", () => {
    const home = makeTempHome();
    const entry = appendLedger(home, {
      id: "l_9_abcdef",
      actor: "user",
      action: "memory_consolidate",
      skillId: "memory/project/web",
      backup: ".backups/l_9_abcdef-memory--project--web.json",
      summary: "consolidated projects/web/memory.md: 20 → 10 chars (1500), entries 2 → 1",
    });
    expect(entry).toEqual({
      id: "l_9_abcdef",
      ts: entry.ts,
      actor: "user",
      action: "memory_consolidate",
      skillId: "memory/project/web",
      backup: ".backups/l_9_abcdef-memory--project--web.json",
      summary: "consolidated projects/web/memory.md: 20 → 10 chars (1500), entries 2 → 1",
    });
    expect(readLedger(home)).toEqual({ entries: [entry], corruptLines: 0 });
  });

  test("appendLedger + readLedger round trip the learn action (a reflector fact: skillId memory/project/<slug>, the fact as summary)", () => {
    const home = makeTempHome();
    const entry = appendLedger(home, {
      id: "l_10_abcdef",
      actor: "agent",
      action: "learn",
      skillId: "memory/project/web",
      taskId: "t_1",
      backup: ".backups/l_10_abcdef-memory--project--web.json",
      beforeHash: hashSkillMd("<!-- note -->\n"),
      afterHash: hashSkillMd("<!-- note -->\n\n- Run bun test before every commit.\n"),
      summary: "Run bun test before  every commit.",
    });
    expect(entry).toEqual({
      id: "l_10_abcdef",
      ts: entry.ts,
      actor: "agent",
      action: "learn",
      skillId: "memory/project/web",
      taskId: "t_1",
      backup: ".backups/l_10_abcdef-memory--project--web.json",
      beforeHash: hashSkillMd("<!-- note -->\n"),
      afterHash: hashSkillMd("<!-- note -->\n\n- Run bun test before every commit.\n"),
      summary: "Run bun test before every commit.",
    });
    expect(readLedger(home)).toEqual({ entries: [entry], corruptLines: 0 });
  });
});
