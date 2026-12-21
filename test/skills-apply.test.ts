// Task 15: the single skills write path (src/skills/apply.ts) — spec §8 steps
// 1-6, the fallbacks, applyOps, move / export / rollback, proposals. Temp hub
// homes only; no real ~/.agy-hub.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyLessons,
  applyOps,
  applyProposal,
  dropProposal,
  exportSkill,
  findForbiddenPattern,
  listProposals,
  moveSkill,
  patchBody,
  proposalsDir,
  readSkillFiles,
  redactLessonText,
  rollbackSkill,
  saveProposal,
  setSkillDisabled,
  writeSkillFiles,
  type Lesson,

} from "../src/skills/apply";
import { listFrontmatterKeys, parseFrontmatter } from "../src/skills/frontmatter";
import { listBackups, readLedger } from "../src/skills/ledger";
import { readUsageEvents } from "../src/skills/usage";
import { loadConfig } from "../src/config";
import type { SkillRecord } from "../src/skills/store";

const tempDirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-apply-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profile: "test", wsPort: 47399, projects: [{ slug: "web", paths: [join(dir, "web")] }] }));
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const SECRET = ["hunter", "two", "value"].join("-"); // built at runtime: a planted .env value
const USE_WHEN = "Use when the rule applies.";

function skillMd(name: string, body: string, description = "Use when the alpha skill applies."): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}
function existingSkill(home: string, name: string, body: string): string {
  const dir = join(home, "skills", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "SKILL.md"), skillMd(name, body), { mode: 0o600 });
  return dir;
}
const mode = (target: string): number => statSync(target).mode & 0o777;
const createLesson = (name: string, body = "Rule one.\n"): Lesson => ({ op: "create", name, description: USE_WHEN, body });

describe("redaction (step 1)", () => {
  test("planted secret values and every token-shaped class become [REDACTED]; plain long words stay", () => {
    const sk = ["sk", "abcdefghijklmnopqrstuvwxyz0123"].join("-");
    const ghp = ["ghp_", "abcdefghijklmnopqrstuvwxyz012345"].join("");
    const xox = ["xoxb", "123456789012-abcdef"].join("-");
    const jwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".");
    const hex40 = "0123456789abcdef0123456789abcdef01234567";
    const b64 = "QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTBhYmNkZWY";
    const text = [
      `password ${SECRET}`,
      `key ${sk}`,
      `token ${ghp}`,
      `slack ${xox}`,
      `jwt ${jwt}`,
      `hash ${hex40}`,
      `b64 ${b64}`,
      "word zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
      "ident applyLessonsWithRedactionAndValidationSteps",
      "plain keep this",
    ].join("\n");
    const out = redactLessonText(text, [SECRET]);
    const lines = out.split("\n");
    expect(lines.slice(0, 7)).toEqual([
      "password [REDACTED]",
      "key [REDACTED]",
      "token [REDACTED]",
      "slack [REDACTED]",
      "jwt [REDACTED]",
      "hash [REDACTED]",
      "b64 [REDACTED]",
    ]);
    expect(lines.slice(7)).toEqual([
      "word zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
      "ident applyLessonsWithRedactionAndValidationSteps",
      "plain keep this",
    ]);
  });

  test("findForbiddenPattern compiles string patterns and reports the first hit", () => {
    expect(findForbiddenPattern("all good", ["never\\d+"])).toBeNull();
    expect(findForbiddenPattern("use key abc123", ["^nope$", "abc\\d+"])?.source).toBe("abc\\d+");
  });
});

describe("applyLessons", () => {
  test("create writes the skill with 0700 dirs / 0600 files, a create ledger entry and a usage event", () => {
    const home = tempHome();
    const report = applyLessons(home, loadConfig(home).config, [createLesson("alpha")], { actor: "agent", taskId: "t_9" });
    expect(report.rejected).toEqual([]);
    expect(report.applied[0]).toMatchObject({ op: "create", skillId: "profile/alpha", name: "alpha", summary: "created profile/alpha" });
    const ledgerId = report.applied[0]!.ledgerId;
    expect(ledgerId).toMatch(/^l_\d+_[0-9a-f]{6}$/);
    const dir = join(home, "skills", "alpha");
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(skillMd("alpha", "Rule one.", USE_WHEN));
    expect(mode(join(home, "skills"))).toBe(0o700);
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "SKILL.md"))).toBe(0o600);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: ledgerId, actor: "agent", action: "create", skillId: "profile/alpha", taskId: "t_9" });
    expect(entries[0]!.afterHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readUsageEvents(home).events).toEqual([{ id: "profile/alpha", type: "create", by: "agent", detail: "created profile/alpha", ts: expect.any(Number) }]);
  });

  test("a planted secret is [REDACTED] in the written file and in the ledger", () => {
    const home = tempHome();
    const report = applyLessons(
      home,
      loadConfig(home).config,
      [{ op: "create", name: "alpha", description: `Use when the ${SECRET} rule applies.`, body: `Log in with ${SECRET} first.`, rationale: `learned from ${SECRET}` }],
      { actor: "agent", secrets: [SECRET] },
    );
    const text = readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).toContain(`description: Use when the [REDACTED] rule applies.`);
    expect(text).toContain("Log in with [REDACTED] first.");
    expect(report.applied[0]!.summary).toBe("learned from [REDACTED]");
    expect(JSON.stringify(readLedger(home).entries)).not.toContain(SECRET);
    expect(parseFrontmatter(text).description).toBe("Use when the [REDACTED] rule applies.");
  });

  test("a forbidden pattern rejects the lesson: ledger reject with the reason, no usage event, nothing written", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const withPattern = { ...config, skills: { ...config.skills, forbiddenPatterns: ["do-not-teach-this"] } };
    const report = applyLessons(home, withPattern, [createLesson("alpha", "Please do-not-teach-this.\n"), createLesson("beta")], { actor: "agent", secrets: [] });
    expect(report.applied.map((entry) => entry.skillId)).toEqual(["profile/beta"]);
    expect(report.rejected).toEqual([{ name: "alpha", skillId: "profile/alpha", reason: "forbidden pattern: do-not-teach-this", ledgerId: expect.stringMatching(/^l_/) }]);
    expect(existsSync(join(home, "skills", "alpha"))).toBe(false);
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.skillId, entry.summary])).toEqual([
      ["reject", "profile/alpha", "forbidden pattern: do-not-teach-this"],
      ["create", "profile/beta", "created profile/beta"],
    ]);
    expect(readUsageEvents(home).events.map((event) => event.id)).toEqual(["profile/beta"]);
  });

  test("validation rejects: name, description, body, size cap, unknown project, patch on a missing skill", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const small = { ...config, skills: { ...config.skills, maxSkillBytes: 16 } };
    const lessons: Lesson[] = [
      { ...createLesson("Bad_Name") },
      { ...createLesson("short-desc"), description: "Use when." },
      { ...createLesson("no-prefix"), description: "Run this whenever a task fails." },
      { ...createLesson("empty-body"), body: "   \n" },
      { ...createLesson("too-big", "x".repeat(20)) },
      { op: "patch", name: "ghost", patch: { mode: "append", text: "More." } },
      { ...createLesson("elsewhere"), scope: "project", projectSlug: "nope" },
      { ...createLesson("web-rule"), scope: "project", projectSlug: "web" },
    ];
    const report = applyLessons(home, small, lessons, { actor: "agent", secrets: [] });
    expect(report.applied.map((entry) => entry.skillId)).toEqual(["project/web/web-rule"]);
    expect(report.rejected.map((entry) => entry.reason)).toEqual([
      'invalid skill name "Bad_Name"',
      "description must be 10-200 characters",
      'description must start with "Use when "',
      "empty body",
      "body exceeds maxSkillBytes (16 bytes)",
      'skill "profile/ghost" not found',
      'unknown project "nope"',
    ]);
    expect(existsSync(join(home, "projects", "web", "skills", "web-rule", "SKILL.md"))).toBe(true);
    expect(readLedger(home).entries.filter((entry) => entry.action === "reject")).toHaveLength(7);
  });

  test("create on an existing name falls back to patch append with a snapshot", () => {
    const home = tempHome();
    const dir = existingSkill(home, "alpha", "Intro.\n");
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");
    const report = applyLessons(home, loadConfig(home).config, [{ ...createLesson("alpha", "Rule one.\n"), description: "Use when a different description applies." }], { actor: "agent", secrets: [] });
    expect(report.applied[0]).toMatchObject({ op: "patch", skillId: "profile/alpha", summary: "appended 1 line(s) to profile/alpha", linesAdded: 1 });
    expect(report.applied[0]!.backup).toBe(`.backups/${report.applied[0]!.ledgerId}-profile--alpha.tar.gz`);
    expect(existsSync(join(home, "skills", ".backups", `${report.applied[0]!.ledgerId}-profile--alpha.tar.gz`))).toBe(true);
    expect(listBackups(home)).toHaveLength(1);
    const after = readFileSync(join(dir, "SKILL.md"), "utf8");
    expect(after).toBe(`${before.trimEnd()}\n\nRule one.\n`);
    expect(after).toContain("Use when the alpha skill applies."); // description untouched
    const [entry] = readLedger(home).entries;
    expect(entry).toMatchObject({ action: "patch", backup: report.applied[0]!.backup, beforeHash: expect.any(String), afterHash: expect.any(String) });
    expect(entry!.beforeHash).not.toBe(entry!.afterHash);
  });

  test("replace_section with a missing heading appends under ## Lessons (created when absent, extended when present)", () => {
    const home = tempHome();
    existingSkill(home, "alpha", "Intro.\n\n## Other\n\nKeep.\n");
    const patch = (text: string): Lesson => ({ op: "patch", name: "alpha", patch: { mode: "replace_section", heading: "Pitfalls", text } });
    const first = applyLessons(home, loadConfig(home).config, [patch("First lesson.")], { actor: "agent", secrets: [] });
    expect(first.applied[0]!.summary).toBe('appended 1 line(s) to profile/alpha under Lessons (heading "Pitfalls" not found)');
    expect(readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8")).toBe(
      skillMd("alpha", "Intro.\n\n## Other\n\nKeep.\n\n## Lessons\n\nFirst lesson."),
    );
    applyLessons(home, loadConfig(home).config, [patch("Second lesson.")], { actor: "agent", secrets: [] });
    expect(readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8")).toBe(
      skillMd("alpha", "Intro.\n\n## Other\n\nKeep.\n\n## Lessons\n\nFirst lesson.\n\nSecond lesson."),
    );
    // Lessons in the middle: the text goes at the END of that section, not after the file.
    existingSkill(home, "beta", "Intro.\n\n## Lessons\n\nOld.\n\n## Other\n\nKeep.\n");
    applyLessons(home, loadConfig(home).config, [{ op: "patch", name: "beta", patch: { mode: "replace_section", heading: "Missing", text: "New." } }], { actor: "agent", secrets: [] });
    expect(readFileSync(join(home, "skills", "beta", "SKILL.md"), "utf8")).toBe(
      skillMd("beta", "Intro.\n\n## Lessons\n\nOld.\n\nNew.\n\n## Other\n\nKeep."),
    );
  });

  test("rationale becomes the one-line ledger summary", () => {
    const home = tempHome();
    const report = applyLessons(home, loadConfig(home).config, [{ ...createLesson("alpha"), rationale: "  always   probe\nthe provider " }], { actor: "agent", secrets: [] });
    expect(report.applied[0]!.summary).toBe("always probe the provider");
    expect(readLedger(home).entries[0]!.summary).toBe("always probe the provider");
  });
});

describe("patchBody (pure)", () => {
  test("replace_body swaps the whole body (curator consolidation only): frontmatter is spliced back verbatim", () => {
    expect(patchBody("Old.\n\n## Section\n\nOlder.\n", { mode: "replace_body", text: "- Fresh rule.\n" })).toEqual({
      body: "- Fresh rule.\n",
      fellBack: false,
      linesAdded: 1,
    });
    const home = tempHome();
    existingSkill(home, "alpha", "Old body.\n");
    const { applied, rejected } = applyOps(
      home,
      loadConfig(home).config,
      [{ kind: "patch", scope: "profile", projectSlug: null, name: "alpha", mode: "replace_body", text: "- Fresh rule.\n", maxBytes: 4096 }],
      { actor: "curator" },
    );
    expect(rejected).toEqual([]);
    expect(applied[0]).toMatchObject({ kind: "patch", skillId: "profile/alpha", summary: "replaced the body of profile/alpha" });
    const text = readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8");
    expect(text.startsWith("---\nname: alpha\n")).toBe(true);
    expect(text).toContain("- Fresh rule.\n");
    expect(text).not.toContain("Old body.");
    expect(readLedger(home).entries.at(-1)).toMatchObject({ actor: "curator", action: "patch", skillId: "profile/alpha" });
  });

  test("append, replace a section up to the next same-or-higher heading, fenced # lines are not headings", () => {
    expect(patchBody("", { mode: "append", text: "Only rule." })).toEqual({ body: "Only rule.\n", fellBack: false, linesAdded: 1 });
    const body = "Intro.\n\n## Pitfalls\n\nOld trap.\n\n### Detail\n\nMore old.\n\n## Other\n\nKeep.\n\n```\n# not a heading\n```\n";
    const replaced = patchBody(body, { mode: "replace_section", heading: "pitfalls", text: "New trap." });
    expect(replaced).toEqual({ body: "Intro.\n\n## Pitfalls\n\nNew trap.\n\n## Other\n\nKeep.\n\n```\n# not a heading\n```\n", fellBack: false, linesAdded: 1 });
    expect(patchBody("Intro.\n", { mode: "replace_section", heading: "Missing", text: "Late." })).toEqual({ body: "Intro.\n\n## Lessons\n\nLate.\n", fellBack: true, linesAdded: 1 });
    expect(patchBody("Rule.\n", { mode: "append", text: "A.\nB." })).toEqual({ body: "Rule.\n\nA.\nB.\n", fellBack: false, linesAdded: 2 });
  });
});

describe("applyOps", () => {
  test("create / patch / archive / restore with their rejection rails", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const created = applyOps(home, config, [{ kind: "create", scope: "profile", name: "alpha", description: "Use when needed for testing.", body: "Rule.", files: { "references/notes.md": "Notes.\n" } }], { actor: "curator" });
    expect(created.applied[0]).toMatchObject({ kind: "create", skillId: "profile/alpha", summary: "created profile/alpha" });
    expect(readFileSync(join(home, "skills", "alpha", "references", "notes.md"), "utf8")).toBe("Notes.\n");
    expect(applyOps(home, config, [{ kind: "create", scope: "profile", name: "alpha", description: "Use when needed for testing.", body: "x" }], { actor: "curator" }).rejected).toEqual([
      { kind: "create", skillId: "profile/alpha", name: "alpha", reason: 'skill "profile/alpha" already exists' },
    ]);
    expect(applyOps(home, config, [{ kind: "patch", scope: "profile", name: "ghost", mode: "append", text: "x" }], { actor: "curator" }).rejected[0]!.reason).toBe('skill "profile/ghost" not found');
    applyOps(home, config, [{ kind: "patch", scope: "profile", name: "alpha", mode: "append", text: "Rule two." }], { actor: "curator" });
    expect(readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8")).toContain("Rule.\n\nRule two.");
    const archived = applyOps(home, config, [{ kind: "archive", scope: "profile", name: "alpha" }], { actor: "curator" });
    expect(archived.applied[0]).toMatchObject({ kind: "archive", skillId: "profile/alpha", backup: expect.stringMatching(/^\.backups\/l_/) });
    expect(existsSync(join(home, "skills", "alpha"))).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--alpha", "SKILL.md"))).toBe(true);
    expect(applyOps(home, config, [{ kind: "restore", scope: "profile", name: "alpha" }], { actor: "curator" }).applied[0]).toMatchObject({ kind: "restore", skillId: "profile/alpha" });
    expect(existsSync(join(home, "skills", "alpha", "references", "notes.md"))).toBe(true);
    expect(applyOps(home, config, [{ kind: "restore", scope: "profile", name: "alpha" }], { actor: "curator" }).rejected[0]!.reason).toBe('no archived copy of "profile/alpha"');
    expect(applyOps(home, config, [{ kind: "archive", scope: "repo", name: "x" }], { actor: "curator" }).rejected[0]!.reason).toBe("repo skills are read-only for the hub");
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.actor])).toEqual([
      ["create", "curator"],
      ["patch", "curator"],
      ["archive", "curator"],
      ["restore", "curator"],
    ]);
    expect(readUsageEvents(home).events.map((event) => event.type)).toEqual(["create", "patch", "archive", "restore"]);
  });

  test("writeSkillFiles refuses paths that escape the skill directory", () => {
    const home = tempHome();
    expect(() => writeSkillFiles(join(home, "skills"), "alpha", { "../escape.md": "x" })).toThrow("refusing to write outside the skill directory");
    expect(existsSync(join(home, "escape.md"))).toBe(false);
    const dir = writeSkillFiles(join(home, "skills"), "alpha", { "SKILL.md": "x" });
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "SKILL.md"))).toBe(0o600);
  });
});

describe("move / export / rollback", () => {
  function record(home: string, scope: "profile" | "project", name: string, files: string[] = []): SkillRecord {
    const dir = scope === "profile" ? join(home, "skills", name) : join(home, "projects", "web", "skills", name);
    return { id: scope === "profile" ? `profile/${name}` : `project/web/${name}`, scope, projectSlug: scope === "project" ? "web" : null, name, description: "Use when the alpha skill applies.", dir, skillMd: join(dir, "SKILL.md"), body: "Rule.", files, bytes: 10, shadowedBy: null, disabled: false };
  }

  test("move copies byte-identically (supporting files too), snapshots and removes the source", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const dir = existingSkill(home, "alpha", "Rule.\n");
    mkdirSync(join(dir, "references"));
    writeFileSync(join(dir, "references", "notes.md"), "Notes.\n");
    const before = readFileSync(join(dir, "SKILL.md"));
    const skill = record(home, "profile", "alpha", ["references/notes.md"]);
    expect(readSkillFiles(skill)).toEqual({ "SKILL.md": skillMd("alpha", "Rule.\n"), "references/notes.md": "Notes.\n" });
    const moved = moveSkill(home, config, skill, { scope: "project", slug: "web" }, { actor: "user" });
    expect(moved).toMatchObject({ kind: "move", skillId: "project/web/alpha", summary: "moved profile/alpha -> project/web/alpha" });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(home, "projects", "web", "skills", "alpha", "SKILL.md")).equals(before)).toBe(true);
    expect(existsSync(join(home, "projects", "web", "skills", "alpha", "references", "notes.md"))).toBe(true);
    expect(existsSync(join(home, "skills", ".backups", `${moved.ledgerId}-profile--alpha.tar.gz`))).toBe(true);
    expect(readLedger(home).entries[0]).toMatchObject({ id: moved.ledgerId, action: "move", skillId: "project/web/alpha", backup: `.backups/${moved.ledgerId}-profile--alpha.tar.gz` });
    expect(readUsageEvents(home).events).toEqual([{ id: "project/web/alpha", type: "create", by: "user", detail: "moved profile/alpha -> project/web/alpha", ts: expect.any(Number) }]);
    expect(() => moveSkill(home, config, record(home, "project", "alpha"), { scope: "project", slug: "web" }, { actor: "user" })).toThrow('skill "project/web/alpha" is already in that scope');
    expect(() => moveSkill(home, config, record(home, "profile", "alpha"), { scope: "project", slug: "nope" }, { actor: "user" })).toThrow('unknown project "nope"');
    existingSkill(home, "alpha", "Again.\n");
    expect(() => moveSkill(home, config, record(home, "profile", "alpha"), { scope: "project", slug: "web" }, { actor: "user" })).toThrow('skill "project/web/alpha" already exists');
    expect(() => moveSkill(home, config, { ...record(home, "profile", "x"), scope: "repo", id: "repo/x" }, { scope: "profile" }, { actor: "user" })).toThrow("repo skills cannot be moved");
  });

  test("export writes <paths[0]>/.agents/skills/<name>/ once, never git, never when skillsRepo is off", () => {
    const home = tempHome();
    mkdirSync(join(home, "web"), { recursive: true });
    existingSkill(home, "alpha", "Rule.\n");
    const config = loadConfig(home).config;
    const exported = exportSkill(home, config, record(home, "profile", "alpha"), "web", { actor: "user" });
    expect(exported.dir).toBe(join(home, "web", ".agents", "skills", "alpha"));
    expect(readFileSync(join(exported.dir, "SKILL.md"), "utf8")).toBe(skillMd("alpha", "Rule.\n"));
    expect(existsSync(join(home, "web", ".git"))).toBe(false);
    expect(readdirSync(join(home, "web"))).toEqual([".agents"]);
    expect(readLedger(home).entries[0]).toMatchObject({ id: exported.ledgerId, action: "export", skillId: "profile/alpha", summary: `exported profile/alpha -> ${exported.dir}` });
    expect(() => exportSkill(home, config, record(home, "profile", "alpha"), "web", { actor: "user" })).toThrow(`already exists: ${exported.dir}`);
    const off = { ...config, projects: [{ ...config.projects[0]!, skillsRepo: "off" as const }] };
    expect(() => exportSkill(home, off, record(home, "profile", "alpha"), "web", { actor: "user" })).toThrow('repo skills are off for project "web"');
    expect(() => exportSkill(home, config, record(home, "profile", "alpha"), "nope", { actor: "user" })).toThrow('unknown project "nope"');
    expect(() => exportSkill(home, config, { ...record(home, "profile", "x"), scope: "repo", id: "repo/x" }, "web", { actor: "user" })).toThrow("repo skills cannot be exported");
    expect(readUsageEvents(home).events).toEqual([]);
  });

  test("rollback restores the previous bytes exactly (newest snapshot, --entry, and back again)", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const dir = existingSkill(home, "alpha", "Original.\n");
    const original = readFileSync(join(dir, "SKILL.md"));
    applyLessons(home, config, [{ op: "patch", name: "alpha", patch: { mode: "append", text: "First." } }], { actor: "agent", secrets: [] });
    const afterFirst = readFileSync(join(dir, "SKILL.md"));
    applyLessons(home, config, [{ op: "patch", name: "alpha", patch: { mode: "append", text: "Second." } }], { actor: "agent", secrets: [] });
    expect(readFileSync(join(dir, "SKILL.md")).equals(afterFirst)).toBe(false);

    const rolled = rollbackSkill(home, config, "profile/alpha");
    expect(rolled.skillId).toBe("profile/alpha");
    expect(rolled.backup).toMatch(/^\.backups\/l_\d+_[0-9a-f]{6}-profile--alpha\.tar\.gz$/);
    expect(readFileSync(join(dir, "SKILL.md")).equals(afterFirst)).toBe(true);
    const rollbackEntry = readLedger(home).entries.find((entry) => entry.id === rolled.ledgerId);
    expect(rollbackEntry).toMatchObject({ action: "rollback", skillId: "profile/alpha", backup: `.backups/${rolled.ledgerId}-profile--alpha.tar.gz`, summary: `rolled back profile/alpha to ${rolled.backup}` });

    // The newest snapshot is now the one the rollback itself took: rolling back again undoes it.
    rollbackSkill(home, config, "profile/alpha");
    expect(readFileSync(join(dir, "SKILL.md"), "utf8").endsWith("First.\n\nSecond.\n")).toBe(true);

    // --entry picks the first patch (its backup holds the original bytes).
    const firstPatch = readLedger(home).entries.find((entry) => entry.action === "patch")!;
    const last = rollbackSkill(home, config, "profile/alpha", { entry: firstPatch.id });
    expect(readFileSync(join(dir, "SKILL.md")).equals(original)).toBe(true);
    expect(() => rollbackSkill(home, config, "profile/alpha", { entry: "l_nope" })).toThrow("unknown ledger entry l_nope");
    expect(() => rollbackSkill(home, config, "repo/alpha")).toThrow("repo skills cannot be rolled back");
    expect(() => rollbackSkill(home, config, "weird")).toThrow('unknown skill id "weird"');
    const fresh = tempHome();
    existingSkill(fresh, "beta", "Hand written.\n");
    expect(() => rollbackSkill(fresh, loadConfig(fresh).config, "profile/beta")).toThrow('no backup to roll back to for "profile/beta"');
    expect(readUsageEvents(fresh).events).toEqual([]);
    expect(readUsageEvents(home).events.at(-1)).toMatchObject({ id: "profile/alpha", type: "patch", by: "user", detail: `rollback ${last.backup}` });
  });
});

describe("setSkillDisabled", () => {
  test("disable adds the skill id, enable removes id and bare-name entries; unknown keys survive", () => {
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", wsPort: 47399, projects: [], skills: { disabled: ["beta"] }, custom: { keep: true } }));
    const config = loadConfig(home).config;
    const next = setSkillDisabled(home, config, "profile/alpha", true);
    expect(next.skills.disabled).toEqual(["beta", "profile/alpha"]);
    setSkillDisabled(home, next, "profile/alpha", false);
    expect(loadConfig(home).config.skills.disabled).toEqual(["beta"]);
    setSkillDisabled(home, config, "profile/beta", false);
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(raw.skills.disabled).toEqual([]);
    expect(raw.custom).toEqual({ keep: true });
    expect(readUsageEvents(home).events.map((event) => [event.id, event.type])).toEqual([["profile/alpha", "disable"], ["profile/alpha", "enable"], ["profile/beta", "enable"]]);
  });
});

describe("proposals", () => {
  test("save -> list -> apply (as the user, proposalId ledgered) -> already applied; drop; unreadable files counted", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    expect(listProposals(home)).toEqual({ proposals: [], corruptFiles: 0 });
    const proposal = saveProposal(home, { taskId: "t_1", lessons: [createLesson("alpha")] });
    expect(proposal).toMatchObject({ version: 1, status: "pending", actor: "agent", taskId: "t_1" });
    expect(proposal.id).toMatch(/^p_\d+_[0-9a-f]{6}$/);
    expect(mode(proposalsDir(home))).toBe(0o700);
    expect(mode(join(proposalsDir(home), `${proposal.id}.json`))).toBe(0o600);
    expect(listProposals(home).proposals.map((entry) => entry.id)).toEqual([proposal.id]);
    const report = applyProposal(home, config, proposal.id, { secrets: [] });
    expect(report.applied[0]!.skillId).toBe("profile/alpha");
    expect(readLedger(home).entries[0]).toMatchObject({ actor: "user", action: "create", proposalId: proposal.id, taskId: "t_1" });
    expect(listProposals(home).proposals[0]).toMatchObject({ status: "applied", appliedLedgerIds: [report.applied[0]!.ledgerId] });
    expect(() => applyProposal(home, config, proposal.id)).toThrow(`proposal ${proposal.id} is already applied`);
    const other = saveProposal(home, { lessons: [] });
    expect(dropProposal(home, other.id).status).toBe("dropped");
    expect(() => dropProposal(home, other.id)).toThrow(`proposal ${other.id} is already dropped`);
    expect(() => applyProposal(home, config, "p_missing")).toThrow("proposal not found: p_missing");
    writeFileSync(join(proposalsDir(home), "garbage.json"), "{ nope", { mode: 0o600 });
    expect(listProposals(home)).toMatchObject({ corruptFiles: 1 });
  });
});

describe("listFrontmatterKeys", () => {
  test("top-level keys in order; nested lines and block scalars skipped; [] without frontmatter", () => {
    expect(listFrontmatterKeys("---\nname: a\ndescription: |\n  Use when\n  nested: nope\nversion: 2\n---\nBody")).toEqual(["name", "description", "version"]);
    expect(listFrontmatterKeys("no frontmatter")).toEqual([]);
    expect(listFrontmatterKeys("---\nname: a\n")).toEqual([]);
  });
});

// Judge findings on the first cut of Task 15: every text field of a lesson is
// redacted (the skill name and the patch heading included), forbidden patterns
// cover everything that is persisted, a patch changes only the body, and a
// proposal nothing was applied from stays pending.
describe("judge fixes: redaction coverage", () => {
  test("a secret-shaped skill name is redacted before it becomes a directory, a ledger id or a CLI error", () => {
    const home = tempHome();
    // `SECRET` is lowercase letters and dashes, so it passes the name regex unless it is redacted first.
    expect(/^[a-z0-9][a-z0-9-]{1,48}$/.test(SECRET)).toBe(true);
    const report = applyLessons(home, loadConfig(home).config, [createLesson(SECRET)], { actor: "agent", secrets: [SECRET] });
    expect(report.applied).toEqual([]);
    expect(report.rejected).toHaveLength(1);
    expect(report.rejected[0]).toMatchObject({ name: "[REDACTED]", skillId: "profile/[REDACTED]", reason: 'invalid skill name "[REDACTED]"' });
    expect(existsSync(join(home, "skills", SECRET))).toBe(false);
    expect(readdirSync(join(home, "skills")).filter((entry) => !entry.startsWith("."))).toEqual([]);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "reject", skillId: "profile/[REDACTED]", summary: 'invalid skill name "[REDACTED]"' });
    expect(JSON.stringify({ entries, report })).not.toContain(SECRET);
    expect(readUsageEvents(home).events).toEqual([]);
  });

  test("a patch heading is redacted before it reaches the ledger summary and the usage detail", () => {
    const home = tempHome();
    existingSkill(home, "alpha", "Intro.");
    const report = applyLessons(
      home,
      loadConfig(home).config,
      [{ op: "patch", name: "alpha", patch: { mode: "replace_section", heading: `Pitfalls ${SECRET}`, text: "New rule." } }],
      { actor: "agent", secrets: [SECRET] },
    );
    expect(report.rejected).toEqual([]);
    expect(report.applied[0]).toMatchObject({
      op: "patch",
      skillId: "profile/alpha",
      summary: 'appended 1 line(s) to profile/alpha under Lessons (heading "Pitfalls [REDACTED]" not found)',
    });
    const { entries } = readLedger(home);
    expect(entries[0]!.summary).toBe(report.applied[0]!.summary);
    expect(readUsageEvents(home).events[0]!.detail).toBe(report.applied[0]!.summary);
    expect(JSON.stringify(readLedger(home))).not.toContain(SECRET);
    expect(JSON.stringify(readUsageEvents(home))).not.toContain(SECRET);
    expect(readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8")).toBe(skillMd("alpha", "Intro.\n\n## Lessons\n\nNew rule."));
  });
});

describe("judge fixes: forbidden patterns and lesson shape", () => {
  test("forbidden patterns also cover the rationale, which is persisted as the ledger summary", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const withPattern = { ...config, skills: { ...config.skills, forbiddenPatterns: ["do-not-teach-this"] } };
    const report = applyLessons(
      home,
      withPattern,
      [{ ...createLesson("alpha"), rationale: "learned from do-not-teach-this" }, createLesson("beta")],
      { actor: "agent", secrets: [] },
    );
    expect(report.rejected).toEqual([{ name: "alpha", skillId: "profile/alpha", reason: "forbidden pattern: do-not-teach-this", ledgerId: expect.any(String) }]);
    expect(report.applied.map((entry) => entry.name)).toEqual(["beta"]);
    expect(existsSync(join(home, "skills", "alpha"))).toBe(false);
  });

  test("a patch lesson that carries a body instead of patch.text is rejected, never silently applied", () => {
    const home = tempHome();
    existingSkill(home, "alpha", "Intro.");
    const report = applyLessons(
      home,
      loadConfig(home).config,
      [{ op: "patch", name: "alpha", body: "This text would be lost.", patch: { mode: "append", text: "New rule." } }],
      { actor: "agent", secrets: [] },
    );
    expect(report.applied).toEqual([]);
    expect(report.rejected[0]).toMatchObject({ name: "alpha", skillId: "profile/alpha", reason: "patch lessons take patch.text, not body" });
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["reject"]);
    expect(readFileSync(join(home, "skills", "alpha", "SKILL.md"), "utf8")).toBe(skillMd("alpha", "Intro."));
  });
});

describe("judge fixes: a patch changes only the body", () => {
  test("extra frontmatter keys and the original quoting survive an append and a section replace", () => {
    const home = tempHome();
    const header = '---\nname: alpha\ndescription: "Use when the alpha skill applies."\nlicense: MIT\nallowed-tools: Bash(git status:*)\n---';
    const dir = join(home, "skills", "alpha");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "SKILL.md"), `${header}\n\nIntro.\n\n## Pitfalls\n\nOld trap.\n`, { mode: 0o600 });
    const report = applyLessons(
      home,
      loadConfig(home).config,
      [
        // `## Pitfalls` is the last heading (its section runs to EOF), so replace it first and append after.
        { op: "patch", name: "alpha", patch: { mode: "replace_section", heading: "Pitfalls", text: "Fresh trap." } },
        { op: "patch", name: "alpha", patch: { mode: "append", text: "New rule." } },
      ],
      { actor: "agent", secrets: [] },
    );
    expect(report.rejected).toEqual([]);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(`${header}\n\nIntro.\n\n## Pitfalls\n\nFresh trap.\n\nNew rule.\n`);
    expect(listFrontmatterKeys(readFileSync(join(dir, "SKILL.md"), "utf8"))).toEqual(["name", "description", "license", "allowed-tools"]);
  });

  test("a skill without parsable frontmatter is rejected instead of being rewritten with an empty description", () => {
    const home = tempHome();
    const dir = join(home, "skills", "alpha");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "SKILL.md"), "No frontmatter here.\n", { mode: 0o600 });
    const report = applyLessons(
      home,
      loadConfig(home).config,
      [{ op: "patch", name: "alpha", patch: { mode: "append", text: "New rule." } }],
      { actor: "agent", secrets: [] },
    );
    expect(report.applied).toEqual([]);
    expect(report.rejected[0]!.reason).toBe('skill "profile/alpha" has no parsable frontmatter');
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("No frontmatter here.\n");
    expect(existsSync(join(home, "skills", ".backups"))).toBe(false);
  });
});

describe("judge fixes: proposal status", () => {
  test("a proposal whose lessons were all rejected stays pending; a partial apply is marked applied", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const allRejected = saveProposal(home, { lessons: [{ op: "create", name: "bad-one", description: "short", body: "Nope." }] });
    const first = applyProposal(home, config, allRejected.id, { secrets: [] });
    expect(first.applied).toEqual([]);
    expect(first.rejected).toHaveLength(1);
    const afterAllRejected = listProposals(home).proposals.find((entry) => entry.id === allRejected.id);
    expect(afterAllRejected).toMatchObject({ status: "pending" });
    expect(afterAllRejected!.appliedAt).toBeUndefined();
    // Still pending: the user can fix the cause and apply again.
    const partial = saveProposal(home, {
      lessons: [createLesson("good-one"), { op: "create", name: "bad-one", description: "short", body: "Nope." }],
    });
    const second = applyProposal(home, config, partial.id, { secrets: [] });
    expect(second.applied.map((entry) => entry.name)).toEqual(["good-one"]);
    expect(second.rejected.map((entry) => entry.name)).toEqual(["bad-one"]);
    expect(listProposals(home).proposals.find((entry) => entry.id === partial.id)).toMatchObject({
      status: "applied",
      appliedLedgerIds: [second.applied[0]!.ledgerId],
    });
  });
});

// Judge round 2 (Gemini, PASS) non-blocking notes closed: forbidden patterns
// apply per field, a patch cannot push a skill past maxSkillBytes, and a
// malformed (non-string) name is a rejection rather than a crash.
describe("judge round 2 notes", () => {
  test("an anchored forbidden pattern matches any single field, not the joined text", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const withPattern = { ...config, skills: { ...config.skills, forbiddenPatterns: ["^do-not-teach-this$"] } };
    const report = applyLessons(
      home,
      withPattern,
      [{ ...createLesson("alpha"), rationale: "do-not-teach-this" }, createLesson("beta"), { ...createLesson("gamma"), body: "do-not-teach-this" }],
      { actor: "agent", secrets: [] },
    );
    expect(report.rejected.map((entry) => [entry.name, entry.reason])).toEqual([
      ["alpha", "forbidden pattern: ^do-not-teach-this$"],
      ["gamma", "forbidden pattern: ^do-not-teach-this$"],
    ]);
    expect(report.applied.map((entry) => entry.name)).toEqual(["beta"]);
  });

  test("a patch that would push the skill past maxSkillBytes is rejected before any snapshot or write", () => {
    const home = tempHome();
    const config = loadConfig(home).config;
    const small = { ...config, skills: { ...config.skills, maxSkillBytes: 16 } };
    const dir = existingSkill(home, "alpha", "Intro.");
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");
    const report = applyLessons(
      home,
      small,
      [
        { op: "patch", name: "alpha", patch: { mode: "append", text: "New rule." } },
        // The create -> append fallback is capped the same way.
        { op: "create", name: "alpha", description: USE_WHEN, body: "New rule." },
      ],
      { actor: "agent", secrets: [] },
    );
    expect(report.applied).toEqual([]);
    expect(report.rejected.map((entry) => entry.reason)).toEqual(["body exceeds maxSkillBytes (16 bytes)", "body exceeds maxSkillBytes (16 bytes)"]);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(before);
    expect(existsSync(join(home, "skills", ".backups"))).toBe(false);
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["reject", "reject"]);
  });

  test("a lesson whose name is not a string is rejected, not thrown", () => {
    const home = tempHome();
    const malformed = { op: "create", name: 42, description: USE_WHEN, body: "Rule." } as unknown as Lesson;
    const report = applyLessons(home, loadConfig(home).config, [malformed, createLesson("beta")], { actor: "agent", secrets: [] });
    expect(report.rejected).toEqual([{ name: "", skillId: "profile/", reason: 'invalid skill name ""', ledgerId: expect.any(String) }]);
    expect(report.applied.map((entry) => entry.name)).toEqual(["beta"]);
  });
});
