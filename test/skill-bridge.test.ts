// Task 25: the Hermes skill bridge (chat-ops spec §9) — the scan, the
// validation codes, the copy rules and the ledger/usage/backup writes of
// `importSkills`. The CLI surface is covered in test/skills-cli.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type AppConfig } from "../src/config";
import { defaultHermesSkillsDir, formatImportLine, importSkills, scanHermesSkills, type ImportLine } from "../src/skills/bridge";
import { loadSkillCatalog } from "../src/skills/store";
import { listBackups, readLedger } from "../src/skills/ledger";
import { readUsageEvents } from "../src/skills/usage";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A hub home with a minimal valid config.json. */
function makeHome(extra: Record<string, unknown> = {}): { home: string; config: AppConfig } {
  const home = makeTempDir("herald-bridge-home-");
  writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }));
  return { home, config: loadConfig(home).config };
}

const SKILL_MD = (name: string, description = `Use when the ${name} skill applies.`, body = "Step one.\n", extra: string[] = []): string =>
  ["---", `name: ${name}`, `description: ${description}`, ...extra, "---", "", body, ""].join("\n");

/** Writes `files` (relative path -> content) under a Hermes-style root; returns the root. */
function makeRoot(files: Record<string, string>): string {
  const root = makeTempDir("herald-bridge-root-");
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, ...rel.split("/"));
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

/** Every file under `dir` with its content (relative POSIX paths, sorted). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(abs, entry.name), childRel);
      else out[childRel] = readFileSync(join(abs, entry.name), "utf8");
    }
  };
  walk(dir, "");
  return out;
}

function names(lines: ImportLine[]): string[] {
  return lines.map((line) => `${line.status} ${line.name}${line.code !== undefined ? ` (${line.code})` : line.reason !== undefined ? ` (${line.reason})` : ""}`);
}

describe("scanHermesSkills", () => {
  test("one skill dir, a flat root and categories/<name> — two levels at most", () => {
    const root = makeRoot({
      "flat/SKILL.md": SKILL_MD("flat"),
      "category/one/SKILL.md": SKILL_MD("one"),
      "category/two/SKILL.md": SKILL_MD("two"),
      "category/empty/keep.txt": "not a skill\n",
      "category/one/references/deep/notes.md": "supporting file\n",
      "too/deep/three/SKILL.md": SKILL_MD("three"),
      "README.md": "not a skill\n",
      ".hidden/SKILL.md": SKILL_MD("hidden"),
      "node_modules/pkg/SKILL.md": SKILL_MD("pkg"),
    });
    const scan = scanHermesSkills(root);
    expect(scan.candidates.map((candidate) => candidate.source)).toEqual(["category/one", "category/two", "flat"]);
    expect(scan.missing).toEqual(["category/empty", "too", "too/deep"]);
    expect(scan.candidates.every((candidate) => existsSync(join(candidate.dir, "SKILL.md")))).toBe(true);

    const single = scanHermesSkills(join(root, "category", "one"));
    expect(single.candidates.map((candidate) => [candidate.source, candidate.dir])).toEqual([["one", realpathSync(join(root, "category", "one"))]]);
    expect(single.missing).toEqual([]);
  });

  test("a symlinked skill directory is a candidate read through its target", () => {
    const root = makeTempDir("herald-bridge-link-root-");
    const target = makeRoot({ "SKILL.md": SKILL_MD("linked") });
    symlinkSync(target, join(root, "linked"));
    const scan = scanHermesSkills(root);
    expect(scan.candidates.map((candidate) => [candidate.source, candidate.dir])).toEqual([["linked", realpathSync(target)]]);
    expect(scan.missing).toEqual([]);
  });

  test("defaultHermesSkillsDir follows $HOME", () => {
    expect(defaultHermesSkillsDir({ HOME: "/tmp/h" })).toBe("/tmp/h/.hermes/skills");
  });
});

describe("importSkills — validation", () => {
  test("every invalid code is reported with its message and nothing is written for it", () => {
    const { home, config } = makeHome();
    const root = makeRoot({
      "nofence/SKILL.md": "no frontmatter here\n",
      "noname/SKILL.md": "---\ndescription: Use when the skill has no name field at all.\n---\n\nBody.\n",
      "Bad_Name/SKILL.md": SKILL_MD("Bad_Name"),
      "shortdesc/SKILL.md": SKILL_MD("shortdesc", "too short"),
      "longdesc/SKILL.md": SKILL_MD("longdesc", `Use when ${"x".repeat(200)}.`),
      "emptybody/SKILL.md": "---\nname: emptybody\ndescription: Use when the skill body is empty.\n---\n\n",
      "ok/SKILL.md": SKILL_MD("ok"),
    });
    // A Latin-1 SKILL.md: not UTF-8, so it is refused rather than decoded with replacement characters.
    mkdirSync(join(root, "notutf8"));
    writeFileSync(
      join(root, "notutf8", "SKILL.md"),
      Buffer.concat([Buffer.from("---\nname: notutf8\ndescription: Use when a latin-1 skill shows up here.\n---\n\nCaf"), Buffer.from([0xe9]), Buffer.from("\n")]),
    );
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(7);
    expect(names(result.lines)).toEqual([
      "skipped Bad_Name (bad_name)",
      "skipped emptybody (empty_body)",
      "skipped longdesc (bad_description)",
      "skipped nofence (missing_frontmatter)",
      "skipped noname (missing_name)",
      "skipped notutf8 (not_utf8)",
      "imported ok",
      "skipped shortdesc (bad_description)",
    ]);
    const byName = new Map(result.lines.map((line) => [line.name, line]));
    expect(byName.get("notutf8")).toMatchObject({ code: "not_utf8", message: '"notutf8": SKILL.md is not UTF-8 text' });
    expect(byName.get("Bad_Name")).toMatchObject({ code: "bad_name", message: '"Bad_Name" does not match the skill name pattern' });
    expect(byName.get("emptybody")).toMatchObject({ code: "empty_body", message: '"emptybody" has no instructions after the frontmatter' });
    expect(byName.get("longdesc")).toMatchObject({ code: "bad_description", message: '"longdesc" needs a description of 10-200 characters' });
    expect(byName.get("shortdesc")).toMatchObject({ code: "bad_description" });
    // Directory fallback: the report names the directory, the loader's rule still rejects it.
    expect(byName.get("noname")).toMatchObject({ code: "missing_name", message: '"noname" has no top-level name in its frontmatter', skillId: "profile/noname" });
    expect(byName.get("nofence")).toMatchObject({ code: "missing_frontmatter", message: '"nofence" has no complete --- frontmatter fence' });
    expect(byName.get("Bad_Name")!.skillId).toBeUndefined();
    expect(readdirSync(join(home, "skills")).filter((name) => !name.startsWith("."))).toEqual(["ok"]);
    expect(readLedger(home).entries.filter((entry) => entry.action === "reject").map((entry) => [entry.skillId, entry.actor])).toEqual([
      // An invalid name is not a skill id: the reject line carries the raw name.
      ["Bad_Name", "user"],
      ["profile/emptybody", "user"],
      ["profile/longdesc", "user"],
      ["profile/nofence", "user"],
      ["profile/noname", "user"],
      ["profile/notutf8", "user"],
      ["profile/shortdesc", "user"],
    ]);
  });

  test("too_large: the byte total of SKILL.md + supporting files stops at skills.maxDirBytes", () => {
    const { home, config } = makeHome({ skills: { maxDirBytes: 300 } });
    const root = makeRoot({
      "big/SKILL.md": SKILL_MD("big"),
      "big/assets/blob.bin": "x".repeat(400),
      "small/SKILL.md": SKILL_MD("small"),
      "small/assets/tiny.txt": "y".repeat(50),
    });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toMatchObject({ name: "big", status: "skipped", code: "too_large" });
    expect(result.lines[0]!.message).toMatch(/^"big" is \d+ bytes, above the 300 byte limit$/);
    expect(result.lines[1]).toMatchObject({ name: "small", status: "imported", files: 2 });
    expect(existsSync(join(home, "skills", "big"))).toBe(false);
  });

  test("a symlinked SKILL.md is materialised as a regular file; a symlinked supporting file is copied, a symlinked supporting directory is skipped and counted", () => {
    const { home, config } = makeHome();
    const outside = makeTempDir("herald-bridge-outside-");
    writeFileSync(join(outside, "real.md"), SKILL_MD("linkedmd"));
    const root = makeRoot({
      "withlink/SKILL.md": SKILL_MD("withlink"),
      "withlink/references/real.md": "Real.\n",
      "outside.md": "Linked.\n",
    });
    mkdirSync(join(root, "linkedmd"));
    symlinkSync(join(outside, "real.md"), join(root, "linkedmd", "SKILL.md"));
    symlinkSync(join(root, "outside.md"), join(root, "withlink", "references", "link.md"));
    mkdirSync(join(outside, "tools"));
    writeFileSync(join(outside, "tools", "tool.sh"), "#!/bin/sh\n");
    symlinkSync(join(outside, "tools"), join(root, "withlink", "scripts"));

    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toMatchObject({ name: "linkedmd", status: "imported", files: 1 });
    expect(result.lines[1]).toMatchObject({ name: "withlink", status: "imported", files: 3, symlinksSkipped: 1 });
    const written = join(home, "skills", "linkedmd", "SKILL.md");
    expect(lstatSync(written).isSymbolicLink()).toBe(false);
    expect(readFileSync(written, "utf8")).toBe(SKILL_MD("linkedmd"));
    expect(readdirSync(join(home, "skills", "withlink", "references")).sort()).toEqual(["link.md", "real.md"]);
    expect(readFileSync(join(home, "skills", "withlink", "references", "link.md"), "utf8")).toBe("Linked.\n");
    expect(lstatSync(join(home, "skills", "withlink", "references", "link.md")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(home, "skills", "withlink", "scripts"))).toBe(false);
  });

  test("forbidden_pattern: a hit in SKILL.md or a supporting file skips the skill", () => {
    const { home, config } = makeHome({ skills: { forbiddenPatterns: ["^nope$", "internal-only-tool"] } });
    const root = makeRoot({
      "clean/SKILL.md": SKILL_MD("clean"),
      "inskill/SKILL.md": SKILL_MD("inskill", undefined, "Run internal-only-tool every time.\n"),
      "inref/SKILL.md": SKILL_MD("inref"),
      "inref/references/notes.md": "Call internal-only-tool.\n",
    });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines.map((line) => [line.name, line.status, line.code])).toEqual([
      ["clean", "imported", undefined],
      ["inref", "skipped", "forbidden_pattern"],
      ["inskill", "skipped", "forbidden_pattern"],
    ]);
    expect(result.lines[1]!.message).toBe("forbidden pattern /internal-only-tool/ matches references/notes.md");
    expect(result.lines[2]!.message).toBe("forbidden pattern /internal-only-tool/ matches SKILL.md");
  });

  test("ambiguous: same target name with different bytes — all skipped; byte-identical copies collapse to the first", () => {
    const { home, config } = makeHome();
    const root = makeRoot({
      "a/dup/SKILL.md": SKILL_MD("dup", undefined, "Version A.\n"),
      "b/dup/SKILL.md": SKILL_MD("dup", undefined, "Version B.\n"),
      "a/same/SKILL.md": SKILL_MD("same"),
      "b/same/SKILL.md": SKILL_MD("same"),
    });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines).toHaveLength(3);
    expect(result.lines[0]).toMatchObject({ name: "dup", source: "a/dup", status: "skipped", code: "ambiguous", skillId: "profile/dup" });
    expect(result.lines[0]!.message).toBe('skill name "dup" exists with different content in: b/dup');
    expect(result.lines[1]).toMatchObject({ name: "same", source: "a/same", status: "imported", files: 1 });
    expect(result.lines[2]).toMatchObject({ name: "dup", source: "b/dup", status: "skipped", code: "ambiguous" });
    expect(result.lines[2]!.message).toBe('skill name "dup" exists with different content in: a/dup');
    expect(existsSync(join(home, "skills", "dup"))).toBe(false);
    expect(existsSync(join(home, "skills", "same"))).toBe(true);
  });

  test("an invalid same-name twin never shadows a valid skill (ambiguity is decided among valid copies only)", () => {
    const { home, config } = makeHome();
    const root = makeRoot({
      "a/twin/SKILL.md": SKILL_MD("twin", undefined, "The good copy.\n"),
      "b/twin/SKILL.md": "---\nname: twin\ndescription: Use when a broken twin must not block the good one.\n---\n\n",
    });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(names(result.lines)).toEqual(["imported twin", "skipped twin (empty_body)"]);
    expect(readFileSync(join(home, "skills", "twin", "SKILL.md"), "utf8")).toContain("The good copy.");
  });

  test("unreadable_file: a supporting file that cannot be read skips the skill instead of being dropped silently", () => {
    const { home, config } = makeHome();
    const root = makeRoot({ "locked/SKILL.md": SKILL_MD("locked"), "locked/references/secret-notes.md": "Notes.\n" });
    chmodSync(join(root, "locked", "references", "secret-notes.md"), 0o000);
    try {
      const result = importSkills(home, config, { from: root, secrets: [] });
      expect(result.lines[0]).toMatchObject({ name: "locked", status: "skipped", code: "unreadable_file" });
      expect(result.lines[0]!.message).toBe('"locked": references/secret-notes.md cannot be read');
      expect(existsSync(join(home, "skills", "locked"))).toBe(false);
    } finally {
      chmodSync(join(root, "locked", "references", "secret-notes.md"), 0o600);
    }
  });
});

describe("importSkills — the copy", () => {
  test("a dry run reports everything and writes nothing", () => {
    const { home, config } = makeHome();
    const root = makeRoot({
      "productivity/pdf/SKILL.md": SKILL_MD("pdf-tools", undefined, "Run pdftk.\n", ["version: 2"]),
      "broken/SKILL.md": "nope\n",
      "empty/keep.txt": "x",
    });
    mkdirSync(join(home, "skills"));
    const before = tree(home);
    const result = importSkills(home, config, { from: root, dryRun: true, secrets: [] });
    expect(names(result.lines)).toEqual(["skipped broken (missing_frontmatter)", "skipped empty (no SKILL.md)", "imported pdf-tools"]);
    expect(result).toMatchObject({ imported: 1, skipped: 2 });
    expect(result.lines[2]).toMatchObject({ source: "productivity/pdf", files: 1, status: "imported", skillId: "profile/pdf-tools" });
    expect(result.lines[2]!.ledgerId).toBeUndefined();
    expect(result.lines[2]!.backup).toBeUndefined();
    expect(tree(home)).toEqual(before);
    expect(readLedger(home).entries).toHaveLength(0);
    expect(readUsageEvents(home).events).toEqual([]);
    expect(listBackups(home)).toEqual([]);
  });

  test("the real import keeps the frontmatter as is, copies only the four supporting dirs and loads afterwards", () => {
    const { home, config } = makeHome();
    const root = makeRoot({
      "productivity/pdf/SKILL.md": SKILL_MD("pdf-tools", "Use when a PDF has to be split or merged.", "Run pdftk.\n", ["version: 2", "tags:", "  - pdf"]),
      "productivity/pdf/references/commands.md": "pdftk …\n",
      "productivity/pdf/scripts/split.sh": "#!/bin/sh\n",
      "productivity/pdf/templates/letter.md": "Dear …\n",
      "productivity/pdf/assets/logo.bin": "BIN",
      "productivity/pdf/LICENSE": "MIT\n",
      "productivity/pdf/.env": "SECRET=1\n",
      "productivity/pdf/node_modules/dep/index.js": "x\n",
      "productivity/pdf/other/notes.md": "not copied\n",
    });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ name: "pdf-tools", source: "productivity/pdf", status: "imported", files: 5, skillId: "profile/pdf-tools" });
    expect(result.lines[0]!.ledgerId).toMatch(/^l_\d+_[0-9a-f]{6}$/);
    const dir = join(home, "skills", "pdf-tools");
    expect(Object.keys(tree(dir)).sort()).toEqual(["SKILL.md", "assets/logo.bin", "references/commands.md", "scripts/split.sh", "templates/letter.md"]);
    const written = readFileSync(join(dir, "SKILL.md"), "utf8");
    expect(written).toBe(SKILL_MD("pdf-tools", "Use when a PDF has to be split or merged.", "Run pdftk.\n", ["version: 2", "tags:", "  - pdf"]));
    expect(existsSync(join(home, "skills", "pdf"))).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "SKILL.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "references")).mode & 0o777).toBe(0o700);
    // The loader sees exactly one valid skill.
    const catalog = loadSkillCatalog({ homeDir: home, config });
    expect(catalog.skills.map((skill) => [skill.id, skill.files])).toEqual([["profile/pdf-tools", ["assets/logo.bin", "references/commands.md", "scripts/split.sh", "templates/letter.md"]]]);
    expect(catalog.problems).toEqual([]);
    // Ledger + telemetry.
    const entries = readLedger(home).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: "user", action: "import", skillId: "profile/pdf-tools", summary: "imported profile/pdf-tools from productivity/pdf" });
    expect(entries[0]!.afterHash).toHaveLength(64);
    expect(entries[0]!.backup).toBeUndefined();
    expect(readUsageEvents(home).events.map((event) => [event.id, event.type, event.by])).toEqual([["profile/pdf-tools", "create", "user"]]);
  });

  test("a body over skills.maxSkillBytes is imported (loader rules only)", () => {
    const { home, config } = makeHome();
    const root = makeRoot({ "big/SKILL.md": SKILL_MD("big", undefined, `${"Rule one.\n".repeat(3000)}`) });
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.imported).toBe(1);
    expect(statSync(join(home, "skills", "big", "SKILL.md")).size).toBeGreaterThan(config.skills.maxSkillBytes);
  });

  test("redaction: a token-shaped string and a secret value become [REDACTED]; the line says redacted", () => {
    const { home, config } = makeHome();
    // Built at runtime so no token-shaped literal lives in the repository.
    const fakeToken = `sk-${"a".repeat(20)}`;
    const root = makeRoot({
      "secret/SKILL.md": SKILL_MD("secret", undefined, `Use ${fakeToken} in the header.\n`),
      "secret/references/env.md": "DAEMON_TOKEN=hunter-two-value\n",
      "clean/SKILL.md": SKILL_MD("clean"),
    });
    const result = importSkills(home, config, { from: root, secrets: ["hunter-two-value"] });
    expect(result.lines[0]).toMatchObject({ name: "clean", status: "imported" });
    expect(result.lines[0]!.redacted).toBeUndefined();
    expect(result.lines[1]).toMatchObject({ name: "secret", status: "imported", redacted: true });
    expect(readFileSync(join(home, "skills", "secret", "SKILL.md"), "utf8")).toContain("Use [REDACTED] in the header.");
    expect(readFileSync(join(home, "skills", "secret", "references", "env.md"), "utf8")).toBe("DAEMON_TOKEN=[REDACTED]\n");
    expect(readFileSync(join(home, "skills", "secret", "SKILL.md"), "utf8")).not.toContain(fakeToken);
  });

  test("binary and non-UTF-8 assets are copied byte for byte; text files are UTF-8", () => {
    const { home, config } = makeHome();
    const root = makeRoot({ "bin/SKILL.md": SKILL_MD("bin"), "bin/assets/logo.bin": "PNG\u0000\u0001\u0002" });
    const latin = Buffer.from([0xff, 0xfe, 0x41, 0x42]);
    writeFileSync(join(root, "bin", "assets", "latin.txt"), latin);
    importSkills(home, config, { from: root, secrets: [] });
    expect(readFileSync(join(home, "skills", "bin", "assets", "logo.bin")).equals(Buffer.from("PNG\u0000\u0001\u0002", "latin1"))).toBe(true);
    expect(readFileSync(join(home, "skills", "bin", "assets", "latin.txt")).equals(latin)).toBe(true);
  });

  test("an existing name is skipped; force snapshots the old tree, swaps atomically and ledgers before/after hashes", () => {
    const { home, config } = makeHome();
    const root = makeRoot({ "cat/dup-name/SKILL.md": SKILL_MD("dup-name", undefined, "New body.\n"), "cat/dup-name/references/new.md": "New.\n" });
    mkdirSync(join(home, "skills", "dup-name", "references"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "skills", "dup-name", "SKILL.md"), SKILL_MD("dup-name", undefined, "Old body.\n"));
    writeFileSync(join(home, "skills", "dup-name", "references", "old.md"), "Old.\n");

    const skipped = importSkills(home, config, { from: root, secrets: [] });
    expect(skipped.lines).toHaveLength(1);
    expect(skipped.lines[0]).toMatchObject({ name: "dup-name", status: "skipped", reason: "exists", skillId: "profile/dup-name" });
    expect(skipped.lines[0]!.message).toBe('skill "profile/dup-name" already exists (use --force to replace it)');
    expect(readFileSync(join(home, "skills", "dup-name", "SKILL.md"), "utf8")).toContain("Old body.");

    const dryForced = importSkills(home, config, { from: root, force: true, dryRun: true, secrets: [] });
    expect(dryForced.lines[0]).toMatchObject({ status: "imported", replaced: true, files: 2, skillId: "profile/dup-name" });
    expect(dryForced.lines[0]!.ledgerId).toBeUndefined();
    expect(dryForced.lines[0]!.backup).toBeUndefined();
    expect(readFileSync(join(home, "skills", "dup-name", "SKILL.md"), "utf8")).toContain("Old body.");

    const forced = importSkills(home, config, { from: root, force: true, secrets: [] });
    const line = forced.lines[0]!;
    expect(line).toMatchObject({ name: "dup-name", status: "imported", replaced: true, files: 2 });
    expect(line.backup).toBe(`.backups/${line.ledgerId}-profile--dup-name.tar.gz`);
    expect(readFileSync(join(home, "skills", "dup-name", "SKILL.md"), "utf8")).toContain("New body.");
    expect(readdirSync(join(home, "skills", "dup-name", "references"))).toEqual(["new.md"]);
    expect(readdirSync(join(home, "skills")).filter((name) => name.startsWith(".import-") || name.includes(".old-"))).toEqual([]);
    const entries = readLedger(home).entries;
    const entry = entries[entries.length - 1]!;
    expect(entry).toMatchObject({ id: line.ledgerId, actor: "user", action: "import", skillId: "profile/dup-name", backup: line.backup });
    expect(entry.beforeHash).not.toBe(entry.afterHash);
    expect(entry.summary).toBe("imported profile/dup-name from cat/dup-name (replaced existing)");
    const events = readUsageEvents(home).events;
    expect(events[events.length - 1]).toMatchObject({ id: "profile/dup-name", type: "patch", by: "user" });
    const listed = Bun.spawnSync(["tar", "-tzf", join(home, "skills", line.backup!)]);
    expect(listed.stdout.toString()).toContain("./references/old.md");
  });

  test("project scope writes into projects/<slug>/skills; an unknown slug or a bad --from throws before writing", () => {
    const { home, config } = makeHome({ projects: [{ slug: "web", paths: ["/tmp/herald-bridge-web"] }] });
    const root = makeRoot({ "cat/webby/SKILL.md": SKILL_MD("webby") });
    const result = importSkills(home, config, { from: root, scope: "project", projectSlug: "web", secrets: [] });
    expect(result.lines[0]).toMatchObject({ name: "webby", status: "imported", skillId: "project/web/webby" });
    expect(existsSync(join(home, "projects", "web", "skills", "webby", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, "skills", "webby"))).toBe(false);
    expect(() => importSkills(home, config, { from: root, scope: "project", projectSlug: "nope", secrets: [] })).toThrow('unknown project "nope"');
    expect(() => importSkills(home, config, { from: join(root, "cat", "webby", "SKILL.md"), secrets: [] })).toThrow("not a directory:");
    expect(() => importSkills(home, config, { from: join(root, "nowhere"), secrets: [] })).toThrow("not a directory:");
    expect(readdirSync(join(home, "projects", "web", "skills"))).toEqual(["webby"]);
  });

  test("a symlinked skill directory is imported through its target", () => {
    const { home, config } = makeHome();
    const root = makeTempDir("herald-bridge-link-");
    const target = makeRoot({ "SKILL.md": SKILL_MD("linked"), "references/notes.md": "Notes.\n" });
    symlinkSync(target, join(root, "linked"));
    const result = importSkills(home, config, { from: root, secrets: [] });
    expect(result.lines[0]).toMatchObject({ name: "linked", source: "linked", status: "imported", files: 2 });
    expect(existsSync(join(home, "skills", "linked", "references", "notes.md"))).toBe(true);
  });
});

// Task 27: --shorten-description — a Hermes description over 200 characters is
// rewritten to its leading sentences before validation instead of being skipped.
describe("importSkills — --shorten-description", () => {
  /** 72 characters: the first sentence of the two-sentence fixtures. */
  const FIRST = "Use when a deployment has to be rolled back to the previous release tag.";
  /** 187 characters: a second sentence that never fits next to the first (FIRST + " " + SECOND = 260). */
  const SECOND = `Triggers: ${'"rollback", '.repeat(14)}"revert".`;
  const APOS_FIRST = "Use when the project's deployment has to be rolled back to the previous release tag.";
  const APOS_SECOND = 'Triggers: "rollback", "revert", "roll back to the previous tag", "откатить релиз на предыдущий тег" and "верни прошлую версию".';
  const skill = (name: string, description: string, extra: string[] = ["version: 2"]): string =>
    ["---", `name: ${name}`, `description: ${description}`, ...extra, "---", "", "Step one.", ""].join("\n");
  const written = (home: string, name: string): string => readFileSync(join(home, "skills", name, "SKILL.md"), "utf8");

  test("over 200 characters is shortened before validation: whole leading sentences, else a cut at a space + …", () => {
    const { home, config } = makeHome();
    // 222 characters in ONE sentence (no terminator before the end): cut at the last space of the first 200.
    const CUT = `Use ${"very ".repeat(40)}long descriptions.`;
    // 224 characters without any terminator: cut at the last space of the first 200.
    const NO_PERIOD = "word ".repeat(45);
    // Exactly 200 characters: inside the rule, nothing to shorten.
    const EXACTLY =
      "Use when a description is exactly two hundred characters long, which the loader still accepts unchanged. Padding words follow so the text reaches the limit precisely and ends on a word: word word then";
    // 201 characters: one over, so the cut rule applies (the last space of the first 200 is their last character).
    const OVER = `${"word ".repeat(39)}word o`;
    expect([FIRST.length, SECOND.length, CUT.length, NO_PERIOD.trim().length, EXACTLY.length, OVER.length]).toEqual([72, 187, 222, 224, 200, 201]);
    const root = makeRoot({
      "cat/sentences/SKILL.md": skill("sentences", `${FIRST} ${SECOND}`),
      "cat/cut/SKILL.md": skill("cut", CUT),
      "cat/no-period/SKILL.md": skill("no-period", NO_PERIOD),
      "cat/exactly/SKILL.md": skill("exactly", EXACTLY),
      "cat/over/SKILL.md": skill("over", OVER),
      "cat/ninedesc/SKILL.md": skill("ninedesc", "too short"),
      "cat/apostrophe/SKILL.md": skill("apostrophe", `${APOS_FIRST} ${APOS_SECOND}`),
    });
    const result = importSkills(home, config, { from: root, secrets: [], shortenDescription: true });
    expect(names(result.lines)).toEqual([
      "imported apostrophe",
      "imported cut",
      "imported exactly",
      "skipped ninedesc (bad_description)",
      "imported no-period",
      "imported over",
      "imported sentences",
    ]);
    expect(result).toMatchObject({ imported: 6, skipped: 1 });
    const byName = new Map(result.lines.map((line) => [line.name, line]));
    expect(byName.get("sentences")!.shortenedDescription).toEqual({ text: FIRST, chars: 72 });
    expect(byName.get("cut")!.shortenedDescription).toEqual({ text: `Use ${"very ".repeat(38)}very…`, chars: 199 });
    expect(byName.get("no-period")!.shortenedDescription).toEqual({ text: `${"word ".repeat(39)}word…`, chars: 200 });
    expect(byName.get("over")!.shortenedDescription).toEqual({ text: `${"word ".repeat(39)}word…`, chars: 200 });
    expect(byName.get("apostrophe")!.shortenedDescription).toEqual({ text: APOS_FIRST, chars: 84 });
    // Exactly 200 characters is inside the rule: nothing to shorten, no detail on the line.
    expect(byName.get("exactly")!.shortenedDescription).toBeUndefined();
    // Under 10 characters stays the loader's rejection, flag or not.
    expect(byName.get("ninedesc")).toMatchObject({ code: "bad_description", message: '"ninedesc" needs a description of 10-200 characters' });
    // Written text: ONLY the description line changes (single-quoted, ' doubled); other keys and the body stay as they were.
    expect(written(home, "sentences")).toBe(["---", "name: sentences", `description: '${FIRST}'`, "version: 2", "---", "", "Step one.", ""].join("\n"));
    expect(written(home, "exactly")).toBe(skill("exactly", EXACTLY));
    expect(written(home, "apostrophe")).toBe(
      ["---", "name: apostrophe", `description: 'Use when the project''s deployment has to be rolled back to the previous release tag.'`, "version: 2", "---", "", "Step one.", ""].join("\n"),
    );
    expect(readdirSync(join(home, "skills")).filter((name) => !name.startsWith(".")).sort()).toEqual(["apostrophe", "cut", "exactly", "no-period", "over", "sentences"]);
    // The loader accepts every shortened copy and sees the shortened text.
    const catalog = loadSkillCatalog({ homeDir: home, config });
    expect(catalog.problems).toEqual([]);
    expect(Object.fromEntries(catalog.skills.map((entry) => [entry.name, entry.description]))).toMatchObject({
      sentences: FIRST,
      apostrophe: APOS_FIRST,
      cut: `Use ${"very ".repeat(38)}very…`,
      over: `${"word ".repeat(39)}word…`,
      exactly: EXACTLY,
    });
    // The ledger import entry carries the same detail.
    expect(readLedger(home).entries.filter((entry) => entry.action === "import").map((entry) => entry.summary)).toEqual([
      "imported profile/apostrophe from cat/apostrophe (description shortened to 84 chars)",
      "imported profile/cut from cat/cut (description shortened to 199 chars)",
      "imported profile/exactly from cat/exactly",
      "imported profile/no-period from cat/no-period (description shortened to 200 chars)",
      "imported profile/over from cat/over (description shortened to 200 chars)",
      "imported profile/sentences from cat/sentences (description shortened to 72 chars)",
    ]);
  });

  test("a dry run shows the shortened text and writes nothing; without the flag the over-long skill is skipped as before", () => {
    const { home, config } = makeHome();
    const root = makeRoot({ "devops/long-one/SKILL.md": skill("long-one", `${FIRST} ${SECOND}`, ["version: 3"]) });
    const dry = importSkills(home, config, { from: root, dryRun: true, secrets: [], shortenDescription: true });
    expect(names(dry.lines)).toEqual(["imported long-one"]);
    expect(dry.lines[0]!.ledgerId).toBeUndefined();
    expect(formatImportLine(dry.lines[0]!, true)).toBe(`would import long-one (from devops/long-one; 1 files; description shortened to 72 chars: "${FIRST}")`);
    expect(existsSync(join(home, "skills"))).toBe(false);
    expect(readLedger(home).entries).toEqual([]);
    expect(readUsageEvents(home).events).toEqual([]);
    // Flag absent: the unchanged skip (one reject ledger line, no skill directory), nothing written.
    const plain = importSkills(home, config, { from: root, secrets: [] });
    expect(names(plain.lines)).toEqual(["skipped long-one (bad_description)"]);
    expect(plain.lines[0]!.shortenedDescription).toBeUndefined();
    expect(existsSync(join(home, "skills", "long-one"))).toBe(false);
    expect(readdirSync(join(home, "skills")).filter((name) => !name.startsWith("."))).toEqual([]);
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.summary])).toEqual([
      ["reject", 'import skipped (bad_description): "long-one" needs a description of 10-200 characters from devops/long-one'],
    ]);
  });

  test("quoted, block-scalar and CRLF sources are rewritten in place: the other keys and the body keep their bytes", () => {
    const { home, config } = makeHome();
    const FOLDED_FIRST =
      "Use when a folded block scalar description runs over several lines, is far too long for the loader and has to be cut before validation.";
    const folded = (descriptionLines: string[]): string =>
      [
        "---",
        "name: folded",
        ...descriptionLines,
        "version: 2",
        "tags:",
        "  - folded",
        "---",
        "",
        "Body line one.",
        "Body line two.",
        "",
      ].join("\r\n");
    const root = makeRoot({
      "cat/folded/SKILL.md": folded([
        "description: >",
        "  Use when a folded block scalar description runs over several lines, is far",
        "  too long for the loader and has to be cut before validation. Triggers:",
        '  "folded block", "блок-скаляр", "многострочное описание".',
      ]),
      "cat/quoted/SKILL.md": ["---", "name: quoted", `description: "${FIRST} Triggers: ${'\\"rollback\\", '.repeat(14)}\\"revert\\"."`, "---", "", "Body.", ""].join("\n"),
    });
    const result = importSkills(home, config, { from: root, secrets: [], shortenDescription: true });
    expect(names(result.lines)).toEqual(["imported folded", "imported quoted"]);
    expect(result.lines[0]!.shortenedDescription).toEqual({ text: FOLDED_FIRST, chars: FOLDED_FIRST.length });
    // The block (three lines) becomes one line; every other line keeps its own CRLF.
    expect(written(home, "folded")).toBe(folded([`description: '${FOLDED_FIRST}'`]));
    expect(written(home, "quoted")).toBe(["---", "name: quoted", `description: '${FIRST}'`, "---", "", "Body.", ""].join("\n"));
    expect(loadSkillCatalog({ homeDir: home, config }).problems).toEqual([]);
  });
});

describe("formatImportLine", () => {
  test("every shape of line", () => {
    expect(formatImportLine({ name: "pdf-tools", source: "productivity/pdf", status: "imported", files: 3, ledgerId: "l_1_abcdef" }, false)).toBe(
      "imported pdf-tools (from productivity/pdf; 3 files; ledger l_1_abcdef)",
    );
    expect(formatImportLine({ name: "pdf-tools", source: "productivity/pdf", status: "imported", files: 3 }, true)).toBe(
      "would import pdf-tools (from productivity/pdf; 3 files)",
    );
    expect(
      formatImportLine(
        { name: "pdf-tools", source: "productivity/pdf", status: "imported", files: 3, redacted: true, symlinksSkipped: 1, ledgerId: "l_1_abcdef" },
        false,
      ),
    ).toBe("imported pdf-tools (from productivity/pdf; 3 files; redacted; 1 symlink skipped; ledger l_1_abcdef)");
    expect(
      formatImportLine(
        {
          name: "pdf-tools",
          source: "productivity/pdf",
          status: "imported",
          files: 3,
          symlinksSkipped: 2,
          replaced: true,
          backup: ".backups/l_1_abcdef-profile--pdf-tools.tar.gz",
          ledgerId: "l_1_abcdef",
        },
        false,
      ),
    ).toBe("imported pdf-tools (from productivity/pdf; 3 files; 2 symlinks skipped; replaced existing; backup .backups/l_1_abcdef-profile--pdf-tools.tar.gz; ledger l_1_abcdef)");
    expect(
      formatImportLine({ name: "pdf-tools", source: "productivity/pdf", status: "imported", files: 3, replaced: true }, true),
    ).toBe("would import pdf-tools (from productivity/pdf; 3 files; replaced existing)");
    expect(formatImportLine({ name: "pdf-tools", source: "productivity/pdf", status: "skipped", reason: "exists" }, false)).toBe("skipped pdf-tools (exists)");
    expect(
      formatImportLine({ name: "pdf-tools", source: "productivity/pdf", status: "skipped", reason: "invalid", code: "bad_description", message: '"pdf-tools" needs a description of 10-200 characters' }, false),
    ).toBe('skipped pdf-tools (invalid: bad_description — "pdf-tools" needs a description of 10-200 characters)');
    expect(formatImportLine({ name: "old-thing", source: "old-thing", status: "skipped", reason: "no SKILL.md" }, false)).toBe("skipped old-thing (no SKILL.md)");
    // Task 27: --shorten-description — the count on a real line, the text on a dry-run line.
    expect(
      formatImportLine({ name: "twg", source: "devops/twg", status: "imported", files: 1, ledgerId: "l_1_abcdef", shortenedDescription: { text: "Use TWG…", chars: 8 } }, false),
    ).toBe("imported twg (from devops/twg; 1 files; description shortened to 8 chars; ledger l_1_abcdef)");
    expect(
      formatImportLine({ name: "twg", source: "devops/twg", status: "imported", files: 1, redacted: true, shortenedDescription: { text: "Use TWG…", chars: 8 } }, true),
    ).toBe('would import twg (from devops/twg; 1 files; description shortened to 8 chars: "Use TWG…"; redacted)');
  });
});
