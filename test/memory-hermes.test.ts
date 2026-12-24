// Tests for the Hermes memory import/export unit (src/memory/hermes.ts): the
// "\n§\n"-delimited parsing exactly as Hermes does it (utf-8-sig, CRLF
// normalised), the pure import plan over the two fact files, the ledger-backed
// run (backup → write → ledger, failure leaves the file untouched), and the
// Hermes-format export that never overwrites without --force. All offline;
// every test builds its own temp hub home and temp Hermes source dir.

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema, type AppConfig } from "../src/config";
import { MEMORY_TEMPLATES, PROJECT_MEMORY_TEMPLATE, memoryContributionChars, memoryEntryLines } from "../src/memory";
import {
  exportMemoryFiles,
  exportableMemoryEntries,
  formatHermesMemory,
  hermesEntryFacts,
  hermesHomeDir,
  hermesMemoriesDir,
  hermesMemoryEntries,
  memoryImportSummary,
  parseHermesProfile,
  planMemoryImport,
  runMemoryImport,
} from "../src/memory/hermes";
import { hashSkillMd, listBackups, readFileBackup, readLedger } from "../src/skills/ledger";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Real-schema config with one project `web`; per-test memory limit overrides merge over the defaults. */
function makeConfig(memoryOverrides: Record<string, number> = {}): AppConfig {
  return appConfigSchema.parse({
    profile: "default",
    wsPort: 47310,
    projects: [{ slug: "web", paths: [join(tmpdir(), "herald-hermes-fake-web")] }],
    memory: memoryOverrides,
  });
}

interface ImportFixture {
  home: string;
  src: string;
  config: AppConfig;
}

/** Temp hub home + temp Hermes source dir with USER.md / MEMORY.md (built at runtime, no real paths). */
function makeImportFixture(
  opts: { userSource?: string; memorySource?: string; memory?: Record<string, number>; noUserFile?: boolean } = {},
): ImportFixture {
  const home = makeTempDir("herald-hermes-home-");
  const src = makeTempDir("herald-hermes-src-");
  if (opts.noUserFile !== true) writeFileSync(join(src, "USER.md"), opts.userSource ?? "u1\n§\nu2", "utf8");
  writeFileSync(join(src, "MEMORY.md"), opts.memorySource ?? "m1", "utf8");
  return { home, src, config: makeConfig(opts.memory ?? {}) };
}

/** Recursive snapshot of a directory: sorted "relative path::content" lines, for before/after identity checks. */
function snapshotDir(root: string): string {
  const parts: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) parts.push(`${rel}::${readFileSync(full, "utf8")}`);
      else parts.push(`${rel}::<special>`);
    }
  };
  walk(root, "");
  return parts.sort().join("\n===\n");
}

describe("hermesMemoryEntries", () => {
  test("splits on the FULL delimiter; pieces are trimmed and empty ones dropped", () => {
    expect(hermesMemoryEntries("a\n§\nb")).toEqual(["a", "b"]);
    expect(hermesMemoryEntries("a\n\n§\n\nb\n")).toEqual(["a", "b"]);
    expect(hermesMemoryEntries("")).toEqual([]);
    expect(hermesMemoryEntries("  \n§\n ")).toEqual([]);
  });

  test("a leading BOM is stripped and CRLF is normalised", () => {
    expect(hermesMemoryEntries("a\r\n§\r\nb")).toEqual(["a", "b"]);
    expect(hermesMemoryEntries("\uFEFFa\n§\nb")).toEqual(["a", "b"]);
  });

  test("a bare section sign inside an entry survives (only \\n§\\n splits)", () => {
    expect(hermesMemoryEntries("a § b\n§\nc")).toEqual(["a § b", "c"]);
  });

  test("no delimiter gives one entry; a multi-line entry stays ONE entry", () => {
    expect(hermesMemoryEntries("solo\n")).toEqual(["solo"]);
    expect(hermesMemoryEntries("line one\nline two\n§\nx")).toEqual(["line one\nline two", "x"]);
  });
});

describe("hermesEntryFacts", () => {
  test("one entry is ONE fact; one leading list marker is dropped", () => {
    expect(hermesEntryFacts("- alpha\n§\nbeta")).toEqual(["alpha", "beta"]);
    expect(hermesEntryFacts("* gamma")).toEqual(["gamma"]);
  });

  test("only ONE marker followed by a space is dropped", () => {
    expect(hermesEntryFacts("- - x")).toEqual(["- x"]);
    expect(hermesEntryFacts("** bold")).toEqual(["** bold"]);
  });

  test("a multi-line entry collapses its whitespace; a bullet-only entry is dropped", () => {
    expect(hermesEntryFacts("line one\n  line two\n§\nx")).toEqual(["line one line two", "x"]);
    expect(hermesEntryFacts("- \n§\nx")).toEqual(["x"]);
  });
});

describe("formatHermesMemory", () => {
  test("no entries gives an empty string; otherwise delimiter-joined with one trailing newline", () => {
    expect(formatHermesMemory([])).toBe("");
    expect(formatHermesMemory(["a", "b"])).toBe("a\n§\nb\n");
  });
});

describe("exportableMemoryEntries", () => {
  test("a commented template has no entries", () => {
    expect(exportableMemoryEntries(MEMORY_TEMPLATES.user)).toEqual([]);
    expect(exportableMemoryEntries(PROJECT_MEMORY_TEMPLATE)).toEqual([]);
  });

  test("entry lines keep their bullets; comment blocks and inline comments are stripped", () => {
    expect(exportableMemoryEntries("- a\n- b\n")).toEqual(["- a", "- b"]);
    expect(exportableMemoryEntries("<!--\nnote\n-->\n- a <!-- x -->\n")).toEqual(["- a"]);
  });
});

describe("hermesHomeDir / hermesMemoriesDir", () => {
  test("HOME decides the hermes home; HERMES_HOME is ignored", () => {
    expect(hermesHomeDir({ HOME: "/oshome" })).toBe("/oshome/.hermes");
    expect(hermesHomeDir({ HOME: "/oshome", HERMES_HOME: "/elsewhere" })).toBe("/oshome/.hermes");
    expect(hermesMemoriesDir({ HOME: "/oshome" })).toBe("/oshome/.hermes/memories");
  });

  test("a named profile lives under profiles/<name>; \"default\" is the default memories dir", () => {
    expect(hermesMemoriesDir({ HOME: "/oshome" }, "work")).toBe("/oshome/.hermes/profiles/work/memories");
    expect(hermesMemoriesDir({ HOME: "/oshome" }, "default")).toBe("/oshome/.hermes/memories");
  });

  test("no HOME falls back to os.homedir()", () => {
    expect(hermesHomeDir({})).toBe(join(homedir(), ".hermes"));
  });
});

describe("parseHermesProfile", () => {
  test("undefined, blank and default (any case) mean the default profile", () => {
    for (const value of [undefined, "", "  ", "default", "DEFAULT"] as const) {
      const parsed = parseHermesProfile(value);
      if (parsed.error !== undefined) throw new Error(`expected the default profile for ${JSON.stringify(value)}`);
      expect(parsed.profile).toBeUndefined();
      expect(parsed.error).toBeUndefined();
    }
  });

  test("a valid name is trimmed and lower-cased", () => {
    const parsed = parseHermesProfile(" Work ");
    if (parsed.error !== undefined) throw new Error(`expected a valid profile, got: ${parsed.error}`);
    expect(parsed.profile).toBe("work");
    expect(parsed.error).toBeUndefined();
  });

  test("invalid names are refused, naming the ORIGINAL value", () => {
    for (const value of ["../x", "a/b", "-a", "a b", "a".repeat(65), "."]) {
      expect(parseHermesProfile(value).error).toBe(
        `invalid --hermes-profile "${value}" (lowercase letters, numbers, - or _, starting with a letter or number)`,
      );
    }
  });
});

describe("planMemoryImport", () => {
  test("a fresh home plans both targets as ready, appending every entry", () => {
    const { home, src, config } = makeImportFixture();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    expect(plans).toHaveLength(2);
    const user = plans[0]!;
    const memory = plans[1]!;
    expect(user.source).toBe("user");
    expect(user.sourcePath).toBe(join(src, "USER.md"));
    expect(user.label).toBe("user.md");
    expect(user.path).toBe(join(home, "user.md"));
    expect(user.skillId).toBe("memory/user");
    expect(user.limit).toBe(config.memory.userMaxChars);
    expect(user.status).toBe("ready");
    expect(user.existed).toBe(false);
    expect(user.before).toBe(MEMORY_TEMPLATES.user);
    expect(user.beforeChars).toBe(0);
    expect(user.added).toEqual(["u1", "u2"]);
    expect(user.skippedDuplicates).toBe(0);
    expect(user.notAdded).toEqual([]);
    expect(user.stopped).toBeUndefined();
    expect(user.afterChars).toBe(memoryContributionChars(user.after));
    expect(memory.source).toBe("memory");
    expect(memory.sourcePath).toBe(join(src, "MEMORY.md"));
    expect(memory.label).toBe("memory.md");
    expect(memory.skillId).toBe("memory/memory");
    expect(memory.limit).toBe(config.memory.memoryMaxChars);
    expect(memory.before).toBe(MEMORY_TEMPLATES.memory);
    expect(memory.added).toEqual(["m1"]);
  });

  test("toProject sends MEMORY.md to the project facts file; the user plan is unchanged", () => {
    const { home, src, config } = makeImportFixture();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src, toProject: "web" });
    expect(plans).toHaveLength(2);
    const user = plans[0]!;
    const memory = plans[1]!;
    expect(user.label).toBe("user.md");
    expect(user.path).toBe(join(home, "user.md"));
    expect(user.skillId).toBe("memory/user");
    expect(user.before).toBe(MEMORY_TEMPLATES.user);
    expect(memory.label).toBe("projects/web/memory.md");
    expect(memory.path).toBe(join(home, "projects", "web", "memory.md"));
    expect(memory.skillId).toBe("memory/project/web");
    expect(memory.before).toBe(PROJECT_MEMORY_TEMPLATE);
    expect(memory.limit).toBe(config.memory.projectMaxChars);
    expect(memory.added).toEqual(["m1"]);
  });

  test("duplicates in the target are skipped: '- U1.' blocks the fact u1", () => {
    const home = makeTempDir("herald-hermes-home-");
    const src = makeTempDir("herald-hermes-src-");
    writeFileSync(join(src, "USER.md"), "u1\n§\nu2", "utf8");
    writeFileSync(join(src, "MEMORY.md"), "m1", "utf8");
    writeFileSync(join(home, "user.md"), "- U1.\n", { encoding: "utf8", mode: 0o600 });
    const config = makeConfig();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.status).toBe("ready");
    expect(user.existed).toBe(true);
    expect(user.added).toEqual(["u2"]);
    expect(user.skippedDuplicates).toBe(1);
    expect(user.notAdded).toEqual([]);
    expect(memoryEntryLines(user.after)).toEqual(["- U1.", "- u2"]);
  });

  test("containment the other way: a longer saved entry blocks a shorter source fact", () => {
    const home = makeTempDir("herald-hermes-home-");
    const src = makeTempDir("herald-hermes-src-");
    writeFileSync(join(src, "USER.md"), "prefers short answers", "utf8");
    writeFileSync(join(src, "MEMORY.md"), "m1", "utf8");
    writeFileSync(join(home, "user.md"), "- Prefers short answers and code as-is\n", { encoding: "utf8", mode: 0o600 });
    const config = makeConfig();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.added).toEqual([]);
    expect(user.skippedDuplicates).toBe(1);
  });

  test("duplicates within one source file are counted too", () => {
    const home = makeTempDir("herald-hermes-home-");
    const src = makeTempDir("herald-hermes-src-");
    writeFileSync(join(src, "USER.md"), "a\n§\nA.", "utf8");
    writeFileSync(join(src, "MEMORY.md"), "m1", "utf8");
    const config = makeConfig();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.added).toEqual(["a"]);
    expect(user.skippedDuplicates).toBe(1);
  });

  test("source order is kept", () => {
    const home = makeTempDir("herald-hermes-home-");
    const src = makeTempDir("herald-hermes-src-");
    writeFileSync(join(src, "USER.md"), "one\n§\ntwo\n§\nthree", "utf8");
    writeFileSync(join(src, "MEMORY.md"), "m1", "utf8");
    const config = makeConfig();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.added).toEqual(["one", "two", "three"]);
    expect(user.after.endsWith("- one\n- two\n- three\n")).toBe(true);
  });

  test("the first over-limit entry stops the import; the rest is reported, never written", () => {
    const { home, src, config } = makeImportFixture({
      memory: { memoryMaxChars: memoryContributionChars(MEMORY_TEMPLATES.memory) + 10 },
      memorySource: "m1\n§\nsecond entry\n§\nthird",
    });
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const memory = plans[1]!;
    expect(memory.status).toBe("ready");
    expect(memory.added).toEqual(["m1"]);
    expect(memory.notAdded).toEqual(["second entry", "third"]);
    expect(memory.stopped).toContain("exceed its limit");
    expect(memoryEntryLines(memory.after)).toEqual(["- m1"]);
    expect(memory.afterChars).toBe(memoryContributionChars(memory.after));
    const user = plans[0]!;
    expect(user.added).toEqual(["u1", "u2"]);
  });

  test("a missing source plans as missing; the other target is unaffected", () => {
    const { home, src, config } = makeImportFixture({ noUserFile: true });
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.status).toBe("missing");
    expect(user.sourcePath).toBe(join(src, "USER.md"));
    expect(user.added).toEqual([]);
    expect(user.notAdded).toEqual([]);
    expect(user.before).toBe("");
    const memory = plans[1]!;
    expect(memory.status).toBe("ready");
    expect(memory.added).toEqual(["m1"]);
  });

  test("a source that cannot be read plans as unreadable", () => {
    if (process.getuid?.() === 0) return; // root reads anything; the case does not apply
    const { home, src, config } = makeImportFixture();
    let plans: ReturnType<typeof planMemoryImport> | undefined;
    try {
      chmodSync(src, 0o000);
      plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    } finally {
      chmodSync(src, 0o700);
    }
    const user = plans[0]!;
    expect(user.status).toBe("unreadable");
    expect(user.sourcePath).toBe(join(src, "USER.md"));
    expect(user.added).toEqual([]);
    expect(plans[1]!.status).toBe("unreadable");
  });

  test("an unreadable target is never replaced: target-unreadable", () => {
    const { home, src, config } = makeImportFixture();
    const userPath = join(home, "user.md");
    writeFileSync(userPath, "- keep\n", { encoding: "utf8", mode: 0o600 });
    let plans: ReturnType<typeof planMemoryImport>;
    try {
      chmodSync(userPath, 0o000);
      plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    } finally {
      chmodSync(userPath, 0o600);
    }
    const user = plans[0]!;
    expect(user.status).toBe("target-unreadable");
    expect(user.existed).toBe(true);
    expect(user.before).toBe("");
    expect(user.added).toEqual([]);
    expect(plans[1]!.status).toBe("ready");
  });

  test("a target entry with an inline comment dedupes", () => {
    const home = makeTempDir("herald-hermes-home-");
    const src = makeTempDir("herald-hermes-src-");
    writeFileSync(join(src, "USER.md"), "A", "utf8");
    writeFileSync(join(src, "MEMORY.md"), "m1", "utf8");
    writeFileSync(join(home, "user.md"), "- a <!-- note -->\n", { encoding: "utf8", mode: 0o600 });
    const config = makeConfig();
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const user = plans[0]!;
    expect(user.added).toEqual([]);
    expect(user.skippedDuplicates).toBe(1);
  });

  test("a multi-line Hermes entry becomes ONE fact", () => {
    const { home, src, config } = makeImportFixture({ memorySource: "line one\nline two\n§\nx" });
    const plans = planMemoryImport({ homeDir: home, config, sourceDir: src });
    const memory = plans[1]!;
    expect(memory.added).toEqual(["line one line two", "x"]);
    expect(memoryEntryLines(memory.after)).toEqual(["- line one line two", "- x"]);
  });

  test("planning writes nothing: the home is byte-identical before and after", () => {
    const { home, src, config } = makeImportFixture();
    const before = snapshotDir(home);
    planMemoryImport({ homeDir: home, config, sourceDir: src });
    expect(snapshotDir(home)).toBe(before);
  });
});

describe("runMemoryImport", () => {
  test("a real run writes both files, appends two ledger entries and one backup per target", () => {
    const { home, src, config } = makeImportFixture();
    const input = { homeDir: home, config, sourceDir: src };
    const plans = planMemoryImport(input);
    const nowMs = 1_700_000_045_678;
    const results = runMemoryImport({ ...input, nowMs });
    expect(results).toHaveLength(2);
    expect(results[0]!.ledgerId).toMatch(/^l_1700000045678_[0-9a-f]{6}$/);
    expect(results[1]!.ledgerId).toMatch(/^l_1700000045678_[0-9a-f]{6}$/);
    expect(results[0]!.error).toBeUndefined();
    expect(results[1]!.error).toBeUndefined();
    const userContent = readFileSync(join(home, "user.md"), "utf8");
    expect(userContent.startsWith(MEMORY_TEMPLATES.user.trimEnd())).toBe(true);
    expect(memoryEntryLines(userContent)).toEqual(["- u1", "- u2"]);
    const memoryContent = readFileSync(join(home, "memory.md"), "utf8");
    expect(memoryEntryLines(memoryContent)).toEqual(["- m1"]);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.action).toBe("import");
    expect(entries[0]!.actor).toBe("user");
    expect(entries[0]!.skillId).toBe("memory/user");
    expect(entries[1]!.action).toBe("import");
    expect(entries[1]!.skillId).toBe("memory/memory");
    expect(entries[0]!.ts).toBe(1_700_000_045);
    expect(results[0]!.ledgerId).toBe(entries[0]!.id);
    expect(results[1]!.ledgerId).toBe(entries[1]!.id);
    expect(entries[0]!.summary).toBe(memoryImportSummary(plans[0]!));
    expect(entries[1]!.summary).toBe(memoryImportSummary(plans[1]!));
    expect(entries[0]!.backup).toBeDefined();
    expect(entries[1]!.backup).toBeDefined();
    expect(entries[0]!.beforeHash).toBe(hashSkillMd(plans[0]!.before));
    expect(entries[0]!.afterHash).toBe(hashSkillMd(plans[0]!.after));
    expect(entries[1]!.beforeHash).toBe(hashSkillMd(plans[1]!.before));
    expect(entries[1]!.afterHash).toBe(hashSkillMd(plans[1]!.after));
    expect(readFileBackup(home, entries[0]!.backup!)).toEqual({
      version: 1,
      kind: "import",
      skillId: "memory/user",
      target: join(home, "user.md"),
      label: "user.md",
      content: MEMORY_TEMPLATES.user,
    });
    expect(readFileBackup(home, entries[1]!.backup!)).toEqual({
      version: 1,
      kind: "import",
      skillId: "memory/memory",
      target: join(home, "memory.md"),
      label: "memory.md",
      content: MEMORY_TEMPLATES.memory,
    });
  });

  test("a project target creates projects/<slug>/memory.md (mode 0600) with its own ledger entry", () => {
    const { home, src, config } = makeImportFixture();
    const input = { homeDir: home, config, sourceDir: src, toProject: "web" };
    const plans = planMemoryImport(input);
    runMemoryImport({ ...input, nowMs: 1_700_000_000_000 });
    const projectPath = join(home, "projects", "web", "memory.md");
    expect(existsSync(projectPath)).toBe(true);
    expect(statSync(projectPath).mode & 0o777).toBe(0o600);
    expect(memoryEntryLines(readFileSync(projectPath, "utf8"))).toEqual(["- m1"]);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.skillId).toBe("memory/user");
    expect(entries[1]!.skillId).toBe("memory/project/web");
    expect(entries[1]!.summary).toBe(memoryImportSummary(plans[1]!));
    expect(readFileBackup(home, entries[1]!.backup!)).toEqual({
      version: 1,
      kind: "import",
      skillId: "memory/project/web",
      target: projectPath,
      label: "projects/web/memory.md",
      content: PROJECT_MEMORY_TEMPLATE,
    });
  });

  test("running the import twice writes nothing the second time", () => {
    const { home, src, config } = makeImportFixture();
    const input = { homeDir: home, config, sourceDir: src };
    runMemoryImport(input);
    const ledgerAfterFirst = readLedger(home).entries.length;
    const backupsAfterFirst = listBackups(home).length;
    expect(ledgerAfterFirst).toBe(2);
    const second = runMemoryImport(input);
    expect(second).toHaveLength(2);
    for (const result of second) {
      expect(result.ledgerId).toBeUndefined();
      expect(result.error).toBeUndefined();
      expect(result.added).toEqual([]);
    }
    expect(readLedger(home).entries).toHaveLength(ledgerAfterFirst);
    expect(listBackups(home)).toHaveLength(backupsAfterFirst);
  });

  test("a dry run writes nothing at all and returns the pure plan", () => {
    const { home, src, config } = makeImportFixture();
    const input = { homeDir: home, config, sourceDir: src };
    const before = snapshotDir(home);
    const results = runMemoryImport({ ...input, dryRun: true });
    expect(snapshotDir(home)).toBe(before);
    expect(results).toEqual(planMemoryImport(input));
  });

  test("a ledger failure restores the previous state and removes the backups", () => {
    const { home, src, config } = makeImportFixture();
    mkdirSync(join(home, "skills"), { recursive: true });
    mkdirSync(join(home, "skills", ".ledger.jsonl")); // a DIRECTORY at the ledger path
    const results = runMemoryImport({ homeDir: home, config, sourceDir: src });
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.error?.startsWith("ledger failed:")).toBe(true);
      expect(result.ledgerId).toBeUndefined();
    }
    expect(existsSync(join(home, "user.md"))).toBe(false);
    expect(existsSync(join(home, "memory.md"))).toBe(false);
    expect(listBackups(home)).toEqual([]);
  });

  test("a partially-imported target is still ledger-backed with the refused entries reported", () => {
    const { home, src, config } = makeImportFixture({
      memory: { memoryMaxChars: memoryContributionChars(MEMORY_TEMPLATES.memory) + 10 },
      memorySource: "m1\n§\nsecond entry\n§\nthird",
    });
    const results = runMemoryImport({ homeDir: home, config, sourceDir: src });
    const memory = results[1]!;
    expect(memory.ledgerId).toBeDefined();
    expect(memory.added).toEqual(["m1"]);
    expect(memory.notAdded).toEqual(["second entry", "third"]);
    expect(memoryEntryLines(readFileSync(join(home, "memory.md"), "utf8"))).toEqual(["- m1"]);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(2);
    const memoryEntry = entries.find((entry) => entry.skillId === "memory/memory")!;
    expect(memoryEntry.summary.endsWith("added 1, skippedDuplicates 0, notAdded 2")).toBe(true);
  });
});

describe("exportMemoryFiles", () => {
  test("exports USER.md / MEMORY.md in Hermes format with modes, budgets and chars", () => {
    const home = makeTempDir("herald-hermes-export-");
    writeFileSync(join(home, "user.md"), `${MEMORY_TEMPLATES.user}- a\n- b\n`, "utf8");
    writeFileSync(join(home, "memory.md"), "- m\n", "utf8");
    const dir = makeTempDir("herald-hermes-todir-");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig(), toDir: dir });
    expect(results).toHaveLength(2);
    expect(readFileSync(join(dir, "USER.md"), "utf8")).toBe("- a\n§\n- b\n");
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("- m\n");
    const user = results[0]!;
    if (user.status !== "exported") throw new Error(`user target should be exported, got ${user.status}`);
    expect(user.sourceLabel).toBe("user.md");
    expect(user.target).toBe(join(dir, "USER.md"));
    expect(user.entries).toBe(2);
    expect(user.chars).toBe("- a\n§\n- b".length);
    expect(user.budget).toBe(1375);
    expect(user.overBudget).toBe(false);
    const memory = results[1]!;
    if (memory.status !== "exported") throw new Error(`memory target should be exported, got ${memory.status}`);
    expect(memory.sourceLabel).toBe("memory.md");
    expect(memory.target).toBe(join(dir, "MEMORY.md"));
    expect(memory.entries).toBe(1);
    expect(memory.chars).toBe("- m".length);
    expect(memory.budget).toBe(2200);
    expect(memory.overBudget).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(statSync(join(dir, "USER.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "MEMORY.md")).mode & 0o777).toBe(0o600);
  });

  test("a project facts file exports to <toDir>/<slug>/MEMORY.md with the memory budget", () => {
    const home = makeTempDir("herald-hermes-export-");
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(join(home, "projects", "web", "memory.md"), "- p1\n", "utf8");
    const dir = makeTempDir("herald-hermes-todir-");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig(), toDir: dir, project: "web" });
    expect(results).toHaveLength(3);
    expect(results[0]!.status).toBe("empty");
    expect(results[1]!.status).toBe("empty");
    const project = results[2]!;
    if (project.status !== "exported") throw new Error(`project target should be exported, got ${project.status}`);
    expect(project.sourceLabel).toBe("projects/web/memory.md");
    expect(project.target).toBe(join(dir, "web", "MEMORY.md"));
    expect(project.entries).toBe(1);
    expect(project.chars).toBe("- p1".length);
    expect(project.budget).toBe(2200);
    expect(readFileSync(project.target, "utf8")).toBe("- p1\n");
  });

  test("missing and comment-only sources export nothing (no target files created)", () => {
    const home = makeTempDir("herald-hermes-export-");
    writeFileSync(join(home, "user.md"), MEMORY_TEMPLATES.user, "utf8"); // comment-only
    const dir = makeTempDir("herald-hermes-todir-");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig(), toDir: dir, project: "web" });
    expect(results).toHaveLength(3);
    const user = results[0]!;
    if (user.status !== "empty") throw new Error(`user target should be empty, got ${user.status}`);
    expect(user.reason).toBe("no entries");
    const memory = results[1]!;
    if (memory.status !== "empty") throw new Error(`memory target should be empty, got ${memory.status}`);
    expect(memory.reason).toBe("no file");
    const project = results[2]!;
    if (project.status !== "empty") throw new Error(`project target should be empty, got ${project.status}`);
    expect(project.reason).toBe("no file");
    expect(existsSync(join(dir, "USER.md"))).toBe(false);
    expect(existsSync(join(dir, "web"))).toBe(false);
  });

  test("without force an existing target file blocks the WHOLE export", () => {
    const home = makeTempDir("herald-hermes-export-");
    writeFileSync(join(home, "user.md"), "- a\n- b\n", "utf8");
    writeFileSync(join(home, "memory.md"), "- m\n", "utf8");
    const dir = makeTempDir("herald-hermes-todir-");
    writeFileSync(join(dir, "MEMORY.md"), "keep\n", "utf8");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig(), toDir: dir });
    expect(results).toHaveLength(2);
    // The file that is there is the refusal; the other target is only blocked by it.
    expect(results[0]).toEqual({ status: "blocked", sourceLabel: "user.md", target: join(dir, "USER.md") });
    expect(results[1]).toEqual({ status: "exists", sourceLabel: "memory.md", target: join(dir, "MEMORY.md") });
    expect(existsSync(join(dir, "USER.md"))).toBe(false);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("keep\n");
  });

  test("with force both targets are written and the pre-existing file is replaced", () => {
    const home = makeTempDir("herald-hermes-export-");
    writeFileSync(join(home, "user.md"), "- a\n- b\n", "utf8");
    writeFileSync(join(home, "memory.md"), "- m\n", "utf8");
    const dir = makeTempDir("herald-hermes-todir-");
    writeFileSync(join(dir, "MEMORY.md"), "old\n", "utf8");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig(), toDir: dir, force: true });
    expect(results).toHaveLength(2);
    expect(results[0]!.status).toBe("exported");
    expect(results[1]!.status).toBe("exported");
    expect(readFileSync(join(dir, "USER.md"), "utf8")).toBe("- a\n§\n- b\n");
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("- m\n");
  });

  test("an over-Hermes-budget export is still written and reported as overBudget", () => {
    const home = makeTempDir("herald-hermes-export-");
    const entries: string[] = [];
    for (let index = 0; index < 20; index++) entries.push(`- f${String(index).padStart(2, "0")}${"x".repeat(65)}`);
    writeFileSync(join(home, "user.md"), `${entries.join("\n")}\n`, "utf8");
    const dir = makeTempDir("herald-hermes-todir-");
    const results = exportMemoryFiles({ homeDir: home, config: makeConfig({ userMaxChars: 5000 }), toDir: dir });
    const user = results[0]!;
    if (user.status !== "exported") throw new Error(`user target should be exported, got ${user.status}`);
    expect(user.entries).toBe(20);
    expect(user.chars).toBe(20 * 70 + 19 * 3);
    expect(user.chars).toBeGreaterThan(1375);
    expect(user.budget).toBe(1375);
    expect(user.overBudget).toBe(true);
    expect(readFileSync(join(dir, "USER.md"), "utf8")).toBe(`${entries.join("\n§\n")}\n`);
  });
});
