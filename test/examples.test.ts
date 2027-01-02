// Task 11 deliverable 3: the shipped examples must always be loadable, and
// the public repository must never carry private, secret or employer strings.
//
// The scan runs over the tracked files — `git ls-files` in a checkout, so
// local scratch files, .env and databases cannot trip it while anything
// committed does. In a tree without `.git` (a `git archive` export, which is
// what the release check and the publication script test: every file in it is
// tracked by construction and `bun install` has added only `node_modules/`)
// the tree itself is walked instead, skipping `.git` and `node_modules`.
// Offending matches are reported as file + line + rule name only — never the
// matched text, so a real secret is not echoed into CI logs.

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appConfigSchema,
  LEGACY_BROAD_RM_RF_PATTERN,
  LEGACY_FORCE_PUSH_DENY_PATTERN,
  loadConfig,
} from "../src/config";
import { loadSkillCatalog } from "../src/skills/store";

const repoRoot = join(import.meta.dir, "..");
const examplesDir = join(repoRoot, "examples");
const placeholderHubHome = "/Users/your-user/.herald";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function exampleConfigNames(): string[] {
  return readdirSync(examplesDir)
    .filter((name) => name.endsWith(".config.json"))
    .sort();
}

/** Every string value in a JSON-compatible tree (object keys ignored). */
function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out);
  }
  return out;
}

describe("examples/*.config.json", () => {
  test("at least the two documented templates are shipped", () => {
    expect(exampleConfigNames()).toEqual(["personal-direct.config.json", "work-pr-gated.config.json"]);
  });

  for (const name of exampleConfigNames()) {
    test(`${name} passes the Zod schema and loadConfig`, () => {
      const raw = JSON.parse(readFileSync(join(examplesDir, name), "utf8")) as unknown;
      const parsed = appConfigSchema.parse(raw);

      // loadConfig reads <homeDir>/config.json: copy the example there.
      const home = mkdtempSync(join(tmpdir(), "herald-example-"));
      tempDirs.push(home);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.json"), JSON.stringify(raw));
      const loaded = loadConfig(home);

      expect(loaded.config.profile).toBe(parsed.profile);
      expect(loaded.config.projects.length).toBeGreaterThanOrEqual(1);
      expect(loaded.config.projects.length).toBe(parsed.projects.length);
      expect(loaded.config.execution.mode).toBe(parsed.execution.mode);
      expect(loaded.config.guardrails.requireApprovalPatterns).not.toContain(LEGACY_BROAD_RM_RF_PATTERN);
      expect(loaded.config.guardrails.denyPatterns).not.toContain(LEGACY_FORCE_PUSH_DENY_PATTERN);
      for (const project of loaded.config.projects) {
        expect(project.paths.length).toBeGreaterThan(0);
        if (project.workflowFile !== null && project.workflowFile !== undefined) {
          // The referenced example workflow must ship next to the configs.
          const relative = project.workflowFile.startsWith(`${placeholderHubHome}/`)
            ? project.workflowFile.slice(`${placeholderHubHome}/`.length)
            : project.workflowFile;
          expect(readdirSync(join(examplesDir, "workflows"))).toContain(relative.replace(/^workflows\//, ""));
        }
      }
      const cronIds = loaded.config.cronJobs.map((job) => job.id);
      expect(new Set(cronIds).size).toBe(cronIds.length);
    });

    test(`${name} only uses placeholder user paths`, () => {
      const strings = collectStrings(JSON.parse(readFileSync(join(examplesDir, name), "utf8")) as unknown);
      const absolutePaths = strings.filter((value) => /^\/(Users|home)\//.test(value));
      expect(absolutePaths.length).toBeGreaterThan(0);
      for (const value of absolutePaths) {
        expect(value.startsWith("/Users/your-user/")).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Example ACP backend configs (examples/acp-backends/*.config.json)
// ---------------------------------------------------------------------------

describe("examples/acp-backends", () => {
  const backendsDir = join(examplesDir, "acp-backends");
  const expected = [
    "claude-code-acp.config.json",
    "codex-acp.config.json",
    "gemini-cli.config.json",
    "opencode.config.json",
  ];

  test("ships all four documented ACP backend templates and README", () => {
    const configs = readdirSync(backendsDir)
      .filter((name) => name.endsWith(".config.json"))
      .sort();
    expect(configs).toEqual(expected);
    expect(readdirSync(backendsDir)).toContain("README.md");
  });

  for (const name of expected) {
    test(`${name} passes schema + loadConfig, leaves models empty, and avoids unsafe flags`, () => {
      const raw = JSON.parse(readFileSync(join(backendsDir, name), "utf8")) as Record<string, unknown>;
      const parsed = appConfigSchema.parse(raw);

      expect(raw.models).toEqual({});
      expect(parsed.acp?.command?.length ?? 0).toBeGreaterThan(0);
      expect(parsed.acp?.command?.join(" ") ?? "").not.toContain("--dangerously-skip-permissions");

      const home = mkdtempSync(join(tmpdir(), "herald-acp-example-"));
      tempDirs.push(home);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.json"), JSON.stringify(raw));
      const loaded = loadConfig(home);
      expect(loaded.config.acp?.command).toEqual(parsed.acp?.command);
      expect(loaded.config.guardrails.requireApprovalPatterns).not.toContain(LEGACY_BROAD_RM_RF_PATTERN);
      expect(loaded.config.guardrails.denyPatterns).not.toContain(LEGACY_FORCE_PUSH_DENY_PATTERN);

      const strings = collectStrings(raw);
      const absolutePaths = strings.filter((value) => /^\/(Users|home)\//.test(value));
      expect(absolutePaths.length).toBeGreaterThan(0);
      for (const value of absolutePaths) {
        expect(value.startsWith("/Users/your-user/")).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Example skills (Task 14 step 8): every shipped seed skill must load as a
// valid skill in the catalog.
// ---------------------------------------------------------------------------

const EXAMPLE_SKILL_NAMES = ["agy-geo-block-fallback", "retry-after-timeout", "time-budget-under-40-min"];

describe("examples/skills", () => {
  const skillsDir = join(examplesDir, "skills");

  test("exactly the three documented seed skills are shipped", () => {
    const names = readdirSync(skillsDir).filter((name) => !name.startsWith(".")).sort();
    expect(names).toEqual(EXAMPLE_SKILL_NAMES);
  });

  for (const name of readdirSync(skillsDir).filter((name) => !name.startsWith(".")).sort()) {
    test(`${name}/SKILL.md loads as a valid skill in the catalog`, () => {
      const raw = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
      // "lessons, not logs": short, generic procedures.
      expect(raw.split("\n").length).toBeLessThanOrEqual(40);
      expect(raw.startsWith("---\n")).toBe(true);

      // Copy the skill into a temp home's profile tier and load the catalog there.
      const home = mkdtempSync(join(tmpdir(), "herald-example-skill-"));
      tempDirs.push(home);
      mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
      cpSync(join(skillsDir, name), join(home, "skills", name), { recursive: true });

      const config = appConfigSchema.parse({ skills: {}, projects: [] });
      const catalog = loadSkillCatalog({ homeDir: home, config });
      expect(catalog.problems).toEqual([]);
      const skill = catalog.skills.find((candidate) => candidate.name === name);
      expect(skill).toBeDefined();
      expect(skill!.name).toBe(name); // name === directory name
      expect(skill!.description.startsWith("Use when ")).toBe(true);
    });
  }
});

// ---------------------------------------------------------------------------
// Example hooks (Task 22): the shipped lifecycle hook is a valid, generic
// `#!/bin/sh` script named after a known event and never fails the daemon.
// ---------------------------------------------------------------------------

describe("examples/hooks", () => {
  const hooksDir = join(examplesDir, "hooks");

  test("exactly task_finished.sh is shipped, executable, and starts a POSIX shell", () => {
    const names = readdirSync(hooksDir).filter((name) => !name.startsWith(".")).sort();
    expect(names).toEqual(["task_finished.sh"]);
    const scriptPath = join(hooksDir, "task_finished.sh");
    expect(statSync(scriptPath).mode & 0o111).not.toBe(0);
    const raw = readFileSync(scriptPath, "utf8");
    expect(raw.startsWith("#!/bin/sh\n")).toBe(true);
    // Generic only: no absolute user paths and no private identifiers (the
    // hygiene scan below covers the rest).
    expect(raw).not.toMatch(/\/(Users|home)\/(?!your-user)[^/\s]+/);
  });

  test("task_finished.sh parses with /bin/sh, consumes stdin and exits 0 even without osascript", () => {
    const home = mkdtempSync(join(tmpdir(), "herald-example-hook-"));
    tempDirs.push(home);
    mkdirSync(join(home, "logs"), { recursive: true });
    const payload = JSON.stringify({
      task: { id: "t_1", title: "Fix the build", status: "done" },
      outcome: { kind: "done", reason: null },
    });
    const result = Bun.spawnSync(["/bin/sh", "-n", join(hooksDir, "task_finished.sh")]);
    expect(result.exitCode).toBe(0);
    const run = Bun.spawnSync({
      cmd: [join(hooksDir, "task_finished.sh")],
      cwd: home,
      stdin: Buffer.from(`${payload}\n`),
      env: {
        ...process.env,
        HERALD_EVENT: "task_finished",
        HERALD_HOME: home,
        HERALD_HOOK: join(hooksDir, "task_finished.sh"),
        // No osascript on this PATH: the notification branch is skipped, the
        // journal line is still written and the exit code stays 0.
        PATH: "/bin",
      },
    });
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(home, "logs", "task-finished.jsonl"), "utf8")).toBe(`${payload}\n`);
  });
});

// ---------------------------------------------------------------------------
// Repository hygiene
// ---------------------------------------------------------------------------

interface HygieneRule {
  label: string;
  regex: RegExp;
}

/** Placeholder homes that are fine to commit; everything else under /Users or /home is not. */
const PLACEHOLDER_HOMES = "(?:Shared|your-user|someone|me|x|you|example)(?![A-Za-z0-9_-])";

// Literals are assembled from fragments so this file never contains the very
// strings it forbids (it is tracked and therefore scans itself).
const USERS_PREFIX = "/Use" + "rs/";
const HOME_PREFIX = "/ho" + "me/";
const EMPLOYER_TERMS = ["mob" + "yrix", "esi" + "mpluss", "gettemp" + "number", "gtn-" + "api", "nice" + "gram", "zro" + "zd", "stanis" + "lav", "дро" + "зд", "polzo" + "vatel"];

const RULES: HygieneRule[] = [
  { label: "employer / private identifiers", regex: new RegExp(EMPLOYER_TERMS.join("|"), "i") },
  { label: "Atlassian / internal tenant host", regex: /\b[a-z0-9-]+\.atlassian\.net\b/i },
  { label: "Telegram bot token", regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { label: "private key block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "OpenAI-style secret key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { label: "AWS access key id", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    label: "personal home directory",
    regex: new RegExp(
      `${USERS_PREFIX.replace("/", "\\/")}(?!${PLACEHOLDER_HOMES})[^/\\s"'` + "`" + String.raw`<>)\\]+` +
        `|${HOME_PREFIX.replace("/", "\\/")}(?!${PLACEHOLDER_HOMES})[a-z]`,
    ),
  },
];

/** A walk of a `.git`-less tree skips the repository metadata and what `bun install` adds. */
const WALK_SKIP_DIRS = new Set([".git", "node_modules"]);

/** The top-level directory of the git checkout `dir` belongs to; null when it is in none (or git is missing). */
function gitTopLevel(dir: string): string | null {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) return null;
    const top = result.stdout.toString().trim();
    return top.length > 0 ? top : null;
  } catch {
    return null;
  }
}

function walkFiles(root: string, relative: string, out: string[]): string[] {
  const entries = readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!WALK_SKIP_DIRS.has(entry.name)) walkFiles(root, rel, out);
    } else {
      out.push(rel);
    }
  }
  return out;
}

/**
 * The tracked files of the source tree at `root`, as relative paths: `git
 * ls-files` when `root` is its own git checkout, otherwise (a `git archive`
 * export has no `.git`) a walk of the tree that skips `.git` and
 * `node_modules`. A tree that merely sits inside another repository is not a
 * checkout of its own: the parent's tracked files are not this tree's.
 */
function listSourceFiles(root: string): string[] {
  const topLevel = gitTopLevel(root);
  if (topLevel !== null && realpathSync(topLevel) === realpathSync(root)) {
    const result = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
    }
    return result.stdout
      .toString()
      .split("\0")
      .filter((entry) => entry.length > 0);
  }
  return walkFiles(root, "", []);
}

function trackedFiles(): string[] {
  return listSourceFiles(repoRoot);
}

/**
 * Per-test timeout of the tests that list the source tree: the three listing
 * tests and the two hygiene scans. One spawns git up to four times (the
 * fixture's `git init` and `git add`, `git rev-parse --show-toplevel`, `git
 * ls-files`) or walks the tree and reads every tracked file — about 2 s at
 * ~0.4 s per spawn (a PATH-first `git` wrapper sleeping 0.35 s before every
 * call, as on a loaded desktop) and 6-7 s during a stall of the machine,
 * against bun's 5 s default. The publication script runs this file as the
 * hygiene gate of a release, so a timeout here refuses the release. The
 * tests that only read and parse a file take milliseconds and keep the
 * default. The timeout only bounds a run that never returns: it lengthens
 * a failing test, a passing one does not wait for it.
 */
const SOURCE_TREE_TEST_TIMEOUT_MS = 30_000;

describe("tracked-file listing (git checkout or git-archive export)", () => {
  function git(cwd: string, args: string[]): void {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  test("in a git checkout only the tracked files are listed (untracked and ignored ones are not)", () => {
    const repo = scratch("herald-hygiene-checkout-");
    git(repo, ["init", "--quiet"]);
    writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
    writeFileSync(join(repo, "tracked.txt"), "tracked");
    writeFileSync(join(repo, "ignored.log"), "ignored");
    writeFileSync(join(repo, "untracked.txt"), "untracked");
    git(repo, ["add", ".gitignore", "tracked.txt"]);
    expect(listSourceFiles(repo)).toEqual([".gitignore", "tracked.txt"]);
  }, SOURCE_TREE_TEST_TIMEOUT_MS);

  test("in a tree without .git (a git archive export) every file is listed except .git/ and node_modules/", () => {
    const tree = scratch("herald-hygiene-export-");
    mkdirSync(join(tree, "src"));
    mkdirSync(join(tree, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(tree, ".git"));
    writeFileSync(join(tree, "package.json"), "{}");
    writeFileSync(join(tree, "src", "a.ts"), "a");
    writeFileSync(join(tree, "node_modules", "pkg", "index.js"), "x");
    writeFileSync(join(tree, ".git", "config"), "x");
    expect(listSourceFiles(tree)).toEqual(["package.json", "src/a.ts"]);
  }, SOURCE_TREE_TEST_TIMEOUT_MS);

  test("a tree inside another repository is walked, not mistaken for that repository's checkout", () => {
    const outer = scratch("herald-hygiene-outer-");
    git(outer, ["init", "--quiet"]);
    writeFileSync(join(outer, "top.txt"), "top");
    git(outer, ["add", "top.txt"]);
    const inner = join(outer, "export");
    mkdirSync(inner);
    writeFileSync(join(inner, "x.md"), "x");
    expect(listSourceFiles(inner)).toEqual(["x.md"]);
  }, SOURCE_TREE_TEST_TIMEOUT_MS);
});

describe("tracked files hygiene", () => {
  test("the tracked-file listing covers the repository (including the example skills)", () => {
    const files = trackedFiles();
    expect(files.length).toBeGreaterThan(20);
    expect(files).toContain("README.md");
    expect(files).toContain("examples/personal-direct.config.json");
    expect(files).toContain("examples/skills/retry-after-timeout/SKILL.md");
  }, SOURCE_TREE_TEST_TIMEOUT_MS);

  test("no private, secret or employer strings exist in any tracked file", () => {
    const files = trackedFiles();
    const offenders: string[] = [];
    let scanned = 0;
    for (const relative of files) {
      const bytes = readFileSync(join(repoRoot, relative));
      if (bytes.length === 0 || bytes.length > 5 * 1024 * 1024) continue;
      if (bytes.includes(0)) continue; // binary asset
      scanned += 1;
      const text = bytes.toString("utf8");
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        for (const rule of RULES) {
          if (rule.regex.test(line)) {
            offenders.push(`${relative}:${index + 1} (${rule.label})`);
          }
        }
      });
    }
    expect(scanned).toBeGreaterThan(20);
    // Only locations are printed, never the matched text.
    expect(offenders).toEqual([]);
  }, SOURCE_TREE_TEST_TIMEOUT_MS);
});
