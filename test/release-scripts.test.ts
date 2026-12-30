// Release preparation: the pins of the release path. This file starts with the
// CHANGELOG pin and is extended by the release-check / publication tasks.
//
// The publication script cuts a release from package.json "version" and refuses
// when the CHANGELOG does not name that version (release spec §3.2), so the
// newest released heading of CHANGELOG.md and package.json are pinned together
// here. Both sides are parsed: nothing below names a version literal.
//
// The release check (scripts/release-smoke.sh, spec §3.1) and the CI workflow
// (spec §3.3) are pinned as contracts: the step list, the flags, the gate lines.
// Running the whole check takes minutes and needs `agy`, so only its cheap
// paths are exercised here (usage, a failing first step, --keep); the full run
// is the release procedure itself.
//
// The publication script (scripts/publish-snapshot.sh, spec §3.2) is the only
// code that pushes, so it is exercised for real against local bare
// repositories (`git init --bare` in a temp dir passed as --remote): the
// first publication, a second release, every refusal. No test touches the
// network: the remote is always a path, and the machine's git config is
// replaced by a test identity so the runs do not depend on it. The tests pin
// the release headline rule — the headline is the first line of the version's
// CHANGELOG section body, the heading text when the body has none — and the
// public identity override (`--identity` / `HERALD_PUBLIC_IDENTITY`), which
// is never written to any git config. A push requires that identity (a usage
// error without one); only a dry run may fall back to the git identity, and
// its summary says so.

import { afterAll, describe, expect, test } from "bun:test";

import { CLI_VERSION } from "../src/version";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");

/**
 * The newest released version of a Keep a Changelog file: the first `## [x.y.z]`
 * heading that is not `## [Unreleased]`. `null` when the file has none.
 */
function topChangelogVersion(changelog: string): string | null {
  for (const line of changelog.split("\n")) {
    const match = /^## \[([^\]]+)\]/.exec(line);
    if (match && match[1] !== "Unreleased") return match[1];
  }
  return null;
}

describe("release preparation", () => {
  test("CHANGELOG.md exists and its top version heading equals the package.json version", () => {
    const changelogPath = join(repoRoot, "CHANGELOG.md");
    expect(existsSync(changelogPath)).toBe(true);

    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    expect(topChangelogVersion(readFileSync(changelogPath, "utf8"))).toBe(pkg.version);
  });

  test("CLI_VERSION is package.json's version — one source of truth, so a bump reaches --version and the daemon_started hook", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
  });
});

// ---------------------------------------------------------------------------
// Release check — scripts/release-smoke.sh (`bun run release:check`, spec §3.1)
// ---------------------------------------------------------------------------

const smokeScript = join(repoRoot, "scripts", "release-smoke.sh");

/** The steps of spec §3.1, in order — the `begin "<title>"` calls of the script. */
const RELEASE_CHECK_STEPS = [
  "git archive $REF",
  "bun install --frozen-lockfile",
  "bun test",
  "bun x tsc --noEmit",
  "bun x tsc --noEmit --noUnusedLocals --noUnusedParameters",
  "init --home <throwaway home> --template personal-direct --non-interactive",
  "doctor --home <throwaway home>",
  "--version == package.json version",
];

/** The gates CI and the release check run after the install (spec §3.3). */
const CI_GATES = [
  "bun install --frozen-lockfile",
  "bun test",
  "bun x tsc --noEmit",
  "bun x tsc --noEmit --noUnusedLocals --noUnusedParameters",
];

const scratchDirs: string[] = [];

/** An empty directory the script may use as TMPDIR, removed with the others afterwards. */
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-release-"));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Per-test timeout of the publication tests that run the script for real
 * against a local bare repository — and of the afterAll that removes what
 * they leave behind. One run spawns git about 35 times — the four reads of
 * the checkout, the snapshot archive, the eleven calls of the hygiene test
 * inside the snapshot, the release repository (init or clone, the tree
 * check, the commit, the tag, the pushes) and the listing of the summary —
 * and a test adds its own bare repository and verification calls: the
 * slowest test here awaits three runs and spawns git about 110 times, 52 s
 * at ~0.4 s per spawn (a PATH-first `git` wrapper sleeping 0.35 s before
 * every call, as on a loaded desktop), against bun's 5 s default. Twice
 * that: the timeout only bounds a run that never returns — it lengthens a
 * failing test, a passing one does not wait for it. The tests that stop
 * before anything is built (usage errors, an unknown ref) spawn no git or up
 * to three times (under 1.5 s the same way) and keep the default.
 */
const PUBLISH_TEST_TIMEOUT_MS = 120_000;

function runScript(args: string[], tmp: string): { exitCode: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync([smokeScript, ...args], {
    cwd: tmp,
    env: { ...process.env, TMPDIR: tmp },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

// The publication dry runs keep their work directory, an installed
// node_modules inside each: about a second to remove on an idle desktop,
// ten at a load average of 18 — more than bun's 5 s default for a hook.
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}, PUBLISH_TEST_TIMEOUT_MS);

describe("release check — scripts/release-smoke.sh", () => {
  test("exists, is executable (the 0o755 bits) and starts with the strict bash prologue", () => {
    expect(existsSync(smokeScript)).toBe(true);
    // Git stores only the executable bit, so the mode is 0755 minus the umask:
    // assert the three x bits rather than an exact umask-dependent value.
    expect(statSync(smokeScript).mode & 0o111).toBe(0o111);
    const source = readFileSync(smokeScript, "utf8");
    expect(source.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(source).toContain("set -euo pipefail");
  });

  test("--help exits 0 and prints the usage (flags and step list)", () => {
    const run = runScript(["--help"], makeScratch());
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("usage: scripts/release-smoke.sh [--ref <ref>] [--keep] [--help]");
    expect(run.stdout).toContain("--ref <ref>");
    expect(run.stdout).toContain("--keep");
    expect(run.stdout).toContain("--help");
    for (const gate of CI_GATES.slice(1)) expect(run.stdout).toContain(gate);
  });

  test("an unknown flag and a valueless --ref are usage errors (exit 2) that create no temp dir", () => {
    const unknownDir = makeScratch();
    const unknown = runScript(["--bogus"], unknownDir);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("unknown argument --bogus");

    const valuelessDir = makeScratch();
    const valueless = runScript(["--ref"], valuelessDir);
    expect(valueless.exitCode).toBe(2);
    expect(valueless.stderr).toContain("--ref needs a value");

    const shortDir = makeScratch();
    expect(runScript(["-x"], shortDir).exitCode).toBe(2);

    // Usage errors exit before mktemp: nothing is left behind.
    for (const dir of [unknownDir, valuelessDir, shortDir]) expect(readdirSync(dir)).toEqual([]);
  });

  test("a bad --ref fails at the archive step: exit 1, one FAIL line, no ok line, temp dir removed", () => {
    const tmp = makeScratch();
    const run = runScript(["--ref", "no-such-ref-for-the-test"], tmp);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toMatch(/^FAIL 1\. git archive no-such-ref-for-the-test$/m);
    expect(run.stdout).not.toMatch(/^ok /m);
    expect(run.stdout).not.toContain("kept:");
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("--keep leaves the temp directory in place and prints its path", () => {
    const tmp = makeScratch();
    const run = runScript(["--ref", "no-such-ref-for-the-test", "--keep"], tmp);
    expect(run.exitCode).toBe(1);
    const kept = /^kept: (.+)$/m.exec(run.stdout)?.[1];
    expect(kept).toBeDefined();
    expect(kept!.startsWith(`${tmp}/`)).toBe(true);
    expect(existsSync(kept!)).toBe(true);
    expect(readdirSync(tmp)).toEqual([kept!.slice(tmp.length + 1)]);
  });

  test("runs exactly the spec §3.1 steps in order and touches git read-only (no push, no tag)", () => {
    const code = readFileSync(smokeScript, "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    const steps = [...code.matchAll(/^begin "(.*)"$/gm)].map((match) => match[1]);
    expect(steps).toEqual(RELEASE_CHECK_STEPS);

    const gitSubcommands = [...code.matchAll(/\bgit (?:-C "\$ROOT" )?([a-z-]+)/g)].map((match) => match[1]);
    expect(gitSubcommands.length).toBeGreaterThanOrEqual(2);
    for (const subcommand of gitSubcommands) expect(["archive", "rev-parse"]).toContain(subcommand);
  });
});

// ---------------------------------------------------------------------------
// package.json — `bun run release:check`
// ---------------------------------------------------------------------------

describe("release check — package.json script", () => {
  test('"release:check" runs scripts/release-smoke.sh', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["release:check"]).toBe("scripts/release-smoke.sh");
  });
});

// ---------------------------------------------------------------------------
// CI — .github/workflows/ci.yml (spec §3.3)
// ---------------------------------------------------------------------------

describe("CI — .github/workflows/ci.yml", () => {
  const workflowPath = join(repoRoot, ".github", "workflows", "ci.yml");

  test("runs on push and pull_request, on ubuntu-latest, with oven-sh/setup-bun", () => {
    expect(existsSync(workflowPath)).toBe(true);
    const workflow = readFileSync(workflowPath, "utf8");
    expect(workflow).toMatch(/^on:\n  push:\n  pull_request:\n/m);
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("oven-sh/setup-bun@");
  });

  test("runs exactly the four gate lines, in order, and references no secrets and no agy", () => {
    const workflow = readFileSync(workflowPath, "utf8");
    const runSteps = workflow
      .split("\n")
      .filter((line) => /^\s*-?\s*run:/.test(line))
      .map((line) => line.replace(/^\s*-?\s*run:\s*/, "").trim());
    expect(runSteps).toEqual(CI_GATES);
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toMatch(/\bagy\b/);
  });
});

// ---------------------------------------------------------------------------
// Publication — scripts/publish-snapshot.sh (spec §3.2, §3.5)
// ---------------------------------------------------------------------------

const publishScript = join(repoRoot, "scripts", "publish-snapshot.sh");

/**
 * The repository the publication tests publish from. In the checkout that is
 * the checkout itself; inside a `git archive` export (the release check) there
 * is no `.git`, so a throwaway git repository is built from the tree once —
 * the script under test resolves its repository from its own path, which is
 * why the tests run the copy that sits inside this repository.
 */
let publishRoot: string | null = null;
function publicationSource(): string {
  if (publishRoot !== null) return publishRoot;
  if (existsSync(join(repoRoot, ".git"))) return (publishRoot = repoRoot);
  const dir = mkdtempSync(join(tmpdir(), "herald-source-"));
  cpSync(repoRoot, dir, {
    recursive: true,
    filter: (src) => !/(?:^|\/)(?:\.git|node_modules|\.worktrees)(?:\/|$)/.test(src),
  });
  const env = gitTestEnv(mkdtempSync(join(tmpdir(), "herald-source-env-")), "set");
  git(dir, ["init", "--quiet"], env);
  git(dir, ["add", "-A"], env);
  git(dir, ["commit", "--quiet", "-m", "fixture: the exported tree"], env);
  return (publishRoot = dir);
}
function publishFrom(): string {
  return join(publicationSource(), "scripts", "publish-snapshot.sh");
}
const packageVersion = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version;

/**
 * The commit subject the script must produce: `herald <version> — <headline>`,
 * where the headline is the first non-blank line of the released version's
 * CHANGELOG section body — the lines after its `## [<version>]` heading, up to
 * the next `## [` heading or the section's first `###` subsection — with a
 * leading `- ` stripped. When the section body has no such line (only `###`
 * subsections or blanks), the headline is the heading text after the dash.
 */
function expectedReleaseSubject(): string {
  const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8").split("\n");
  const headingIndex = changelog.findIndex((line) => /^## \[[^\]]+\]/.test(line) && !line.startsWith("## [Unreleased]"));
  if (headingIndex === -1) throw new Error("CHANGELOG.md has no released heading");
  const heading = changelog[headingIndex]!;
  // The section body: the lines after the heading, up to the next `## [`
  // heading or the section's first `###` subsection.
  const body: string[] = [];
  for (const line of changelog.slice(headingIndex + 1)) {
    if (/^## \[/.test(line) || /^###/.test(line)) break;
    body.push(line);
  }
  const lead = body.find((line) => line.trim().length > 0);
  const headline =
    lead === undefined
      ? heading.replace(/^## \[[^\]]+\]/, "").replace(/^\s*[-—–]\s*/, "").trimEnd()
      : lead.replace(/^\s*-\s+/, "").trim();
  return headline.length > 0 ? `herald ${packageVersion} — ${headline}` : `herald ${packageVersion}`;
}

/** The next patch version after `version`: 0.1.0 -> 0.1.1. */
function nextPatch(version: string): string {
  return version.replace(/\.(\d+)$/, (_, last: string) => `.${Number(last) + 1}`);
}

/** The next patch version after package.json — the second release of the tests. */
const nextVersion = nextPatch(packageVersion);
const thirdVersion = nextPatch(nextVersion);
const fourthVersion = nextPatch(thirdVersion);
const fifthVersion = nextPatch(fourthVersion);
const sixthVersion = nextPatch(fifthVersion);

/**
 * The filler bullets of the big-changelog fixture (the sixth release). Each
 * line is 86 bytes, so 4000 of them make the released history about 336 KB —
 * larger than any pipe buffer (macOS: 16 KB, growing to 64 KB; Linux: 64 KB)
 * with a wide margin, so the writer of a pipe is still busy when the reader
 * exits at the top released heading.
 */
const BIG_CHANGELOG_BULLETS = 4000;

const DROPPED_ENV_KEYS = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "HERALD_PUBLIC_REMOTE", "HERALD_PUBLIC_IDENTITY"]);
const DROPPED_ENV_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_", "GIT_AUTHOR_", "GIT_COMMITTER_"];

/** The git identity of every test run: herald release test <release-test@example.invalid>. */
const TEST_IDENTITY_NAME = "herald release test";
const TEST_IDENTITY_EMAIL = "release-test@example.invalid";
const TEST_IDENTITY = `${TEST_IDENTITY_NAME} <${TEST_IDENTITY_EMAIL}>`;
/** A public identity for the override tests — the reserved `.invalid` TLD, like the test identity. */
const PUBLIC_IDENTITY = "Public Maintainer <public-maintainer@example.invalid>";

/**
 * The environment of every git call and script run of these tests: the
 * machine's git config (identity, init.defaultBranch, hooks) is replaced by a
 * test identity — or by none (`identity: "unset"`) — and TMPDIR is the scratch
 * dir, so a kept temp directory is cleaned up with it.
 */
function gitTestEnv(tmp: string, identity: "set" | "unset"): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || DROPPED_ENV_KEYS.has(key) || DROPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    env[key] = value;
  }
  const config = join(tmp, "gitconfig");
  writeFileSync(config, `[user]\n\tname = ${TEST_IDENTITY_NAME}\n\temail = ${TEST_IDENTITY_EMAIL}\n`);
  env.GIT_CONFIG_GLOBAL = identity === "set" ? config : "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.TMPDIR = tmp;
  return env;
}

/** `git <args>` in `cwd`; the trimmed stdout, or the stderr in the thrown error. */
function git(cwd: string, args: string[], env: Record<string, string>): string {
  const run = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

/** `author, committer` of HEAD in `cwd` (`Name <email>` each) and the tagger of its only tag. */
function identities(cwd: string, env: Record<string, string>): { author: string; committer: string; tagger: string } {
  const [author, committer] = git(cwd, ["log", "-1", "--format=%an <%ae>%n%cn <%ce>"], env).split("\n");
  const tagger = git(cwd, ["for-each-ref", "refs/tags", "--format=%(taggername) %(taggeremail)"], env);
  return { author: author!, committer: committer!, tagger };
}

function runPublish(script: string, args: string[], env: Record<string, string>): { exitCode: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync([script, ...args], { cwd: env.TMPDIR, env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** A local bare repository under `tmp` standing in for the public remote; its HEAD is `main` (a host's default). */
function makeBare(tmp: string, env: Record<string, string>): string {
  const dir = join(tmp, "bare.git");
  git(tmp, ["init", "--quiet", "--bare", dir], env);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"], env);
  return dir;
}

/** The temp directories a publish run left under `tmp`. */
function publishTempDirs(tmp: string): string[] {
  return readdirSync(tmp).filter((name) => name.startsWith("herald-publish."));
}

interface CloneFixture {
  dir: string;
  env: Record<string, string>;
  /** package.json bumped, CHANGELOG not yet: the script must refuse this ref. */
  mismatch: string;
  /** The CHANGELOG entry and a docs change on top: a publishable second release. */
  release: string;
  /** The third release — a CHANGELOG section of `###` lists only: the headline falls back to the heading text. */
  listsOnly: string;
  /** The fourth release — its section lead is a bullet: the headline is the bullet's text without the `- `. */
  bullet: string;
  /** The fifth release — its CHANGELOG has CRLF line ends: the `\r` of a blank line is not the section's lead. */
  crlf: string;
  /** A file tracked despite the snapshot's own .gitignore: the release tree would lose it. */
  ignored: string;
  /** A file the hygiene test rejects: the publication must stop. */
  leaky: string;
  /** The sixth release — the released history below its heading is larger than any pipe buffer: thousands of filler bullets in the oldest section. */
  big: string;
}

let cloneFixture: CloneFixture | null = null;

/**
 * A throwaway clone of the checkout: the refs the private checkout must never
 * carry (a CHANGELOG mismatch, a second release, a hygiene offender) are
 * committed here and published from here — the script under test is the
 * working tree's copy, so the fixture also works before it is committed.
 */
function releases(tmp: string): CloneFixture {
  if (cloneFixture !== null) return cloneFixture;
  const dir = join(tmp, "src");
  const env = gitTestEnv(tmp, "set");
  git(tmp, ["clone", "--quiet", publicationSource(), dir], env);
  copyFileSync(publishScript, join(dir, "scripts", "publish-snapshot.sh"));

  const commit = (message: string): string => {
    git(dir, ["add", "-A"], env);
    git(dir, ["commit", "--quiet", "-m", message], env);
    return git(dir, ["rev-parse", "HEAD"], env);
  };

  /**
   * `changelog` with one more released section — `## [version] — date` and
   * its body — on top of the released ones, below whatever `## [Unreleased]`
   * holds (its own bullets must not end up inside the new section).
   */
  const withRelease = (changelog: string, version: string, date: string, body: string): string =>
    changelog.replace(/^## \[(?!Unreleased\])/m, `## [${version}] — ${date}\n\n${body}\n\n## [`);
  const bump = (from: string, to: string): void => {
    writeFileSync(join(dir, "package.json"), readFileSync(join(dir, "package.json"), "utf8").replace(`"version": "${from}"`, `"version": "${to}"`));
  };
  const addSection = (version: string, date: string, body: string): void => {
    writeFileSync(join(dir, "CHANGELOG.md"), withRelease(readFileSync(join(dir, "CHANGELOG.md"), "utf8"), version, date, body));
  };

  writeFileSync(join(dir, "package.json"), readFileSync(join(dir, "package.json"), "utf8").replace(`"version": "${packageVersion}"`, `"version": "${nextVersion}"`));
  const mismatch = commit("bump the version without a CHANGELOG entry");

  addSection(nextVersion, "2026-12-18", "A docs change.");
  appendFileSync(join(dir, "README.md"), "\nA docs change for the second release.\n");
  const release = commit("the second release");

  // The third release: its CHANGELOG section is only `###` lists, so the
  // release headline falls back to the heading text after the dash.
  bump(nextVersion, thirdVersion);
  addSection(thirdVersion, "2026-12-19", "### Added\n\n- A list item that is not a headline.");
  const listsOnly = commit("the third release: a CHANGELOG section of ### lists only");

  // The fourth release: its CHANGELOG section lead is a bullet, so the
  // headline is the bullet's text without the `- ` (the `###` subsection is
  // skipped).
  bump(thirdVersion, fourthVersion);
  addSection(fourthVersion, "2026-12-20", "- Cron failures are reported in chat.\n\n### Fixed\n\n- Cron failures.");
  const bullet = commit("the fourth release: a bullet as the section lead");

  // The fifth release: its CHANGELOG carries CRLF line ends (an editor that
  // keeps them) — the headline must still be the section's lead line, not
  // the `\r` of the blank line after the heading.
  bump(fourthVersion, fifthVersion);
  addSection(fifthVersion, "2026-12-21", "A CRLF changelog still has a headline.");
  writeFileSync(join(dir, "CHANGELOG.md"), readFileSync(join(dir, "CHANGELOG.md"), "utf8").replace(/\n/g, "\r\n"));
  const crlf = commit("the fifth release: the CHANGELOG with CRLF line ends");

  // Tracked despite the snapshot's own `*.log` rule: `git add -A` would
  // silently drop it from the release, so the script must refuse this ref.
  writeFileSync(join(dir, "tracked-but-ignored.log"), "tracked\n");
  git(dir, ["add", "--force", "tracked-but-ignored.log"], env);
  const ignored = commit("track a file the snapshot's .gitignore hides");

  // Assembled at runtime: the token shape must not appear in a tracked file.
  writeFileSync(join(dir, "leak.txt"), `token sk-${"a".repeat(20)}\n`);
  const leaky = commit("a file the hygiene test rejects");

  // The sixth release: the released history below the top released heading is
  // larger than any pipe buffer — thousands of filler bullets in the oldest
  // section. A `printf … | awk` whose awk exits at that heading (both
  // extraction rules do) still has the bulk to write at that moment: the
  // writer takes SIGPIPE and the pipeline fails under `set -o pipefail`
  // (exit 141). The bulk must sit BELOW the exit point — above it the writer
  // has finished by the time awk exits (measured: 332 KB above passes, 130 KB
  // below fails every time). LF line ends again: the size is under test. The
  // hygiene offender and the ignored file of the two refs above are gone
  // again — this snapshot must pass the hygiene test and the tree check.
  rmSync(join(dir, "leak.txt"));
  rmSync(join(dir, "tracked-but-ignored.log"));
  const changelogPath = join(dir, "CHANGELOG.md");
  writeFileSync(changelogPath, readFileSync(changelogPath, "utf8").replace(/\r\n/g, "\n"));
  bump(fifthVersion, sixthVersion);
  addSection(sixthVersion, "2026-12-22", "A CHANGELOG larger than any pipe buffer still has a headline.");
  const filler = Array.from(
    { length: BIG_CHANGELOG_BULLETS },
    (_, index) => `- Older release filler entry ${String(index).padStart(4, "0")}: the published history, nothing to extract here.\n`,
  ).join("");
  appendFileSync(changelogPath, filler);
  const big = commit("the sixth release: a released history larger than any pipe buffer");

  cloneFixture = { dir, env, mismatch, release, listsOnly, bullet, crlf, ignored, leaky, big };
  return cloneFixture;
}

describe("publication — scripts/publish-snapshot.sh", () => {
  test("exists, is executable (the 0o755 bits), starts with the strict prologue and carries no account, URL or personal path", () => {
    expect(existsSync(publishScript)).toBe(true);
    expect(statSync(publishScript).mode & 0o111).toBe(0o111);
    const source = readFileSync(publishScript, "utf8");
    expect(source.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(source).toContain("set -euo pipefail");
    expect(source).not.toMatch(/https?:\/\/|\/Users\/|\/home\//);
  });

  test("touches the private checkout read-only and pushes nothing but plain `public main` and `public v<version>` (never forced)", () => {
    // The usage text, the comments and every quoted message or step title
    // are dropped; the directory git is pointed at stays visible (a quoted
    // command substitution that runs git is kept whole).
    const code = readFileSync(publishScript, "utf8")
      .replace(/cat <<'USAGE'\n[\s\S]*?\nUSAGE\n/, "")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .map((line) =>
        line
          .replaceAll('"$ROOT"', "ROOT")
          .replaceAll('"$REPO"', "REPO")
          .replaceAll('"$WORK"', "WORK")
          .replaceAll('"$SNAP"', "SNAP")
          .replaceAll('"$TAG"', "TAG")
          .replace(/"(?!\$\(git )[^"]*"/g, ""),
      )
      .join("\n");

    // Every git call either names its directory — and inside the private
    // checkout (ROOT) it only ever reads — or is a step command, which runs
    // in the directory run_step is given: never the checkout. (`git` at the
    // start of a token: `.git` in a find expression is not a git call.)
    const gitLines = code.split("\n").filter((line) => /(^|[\s(<])git /.test(line));
    expect(gitLines.length).toBeGreaterThan(8);
    for (const line of gitLines) {
      const pointed = [...line.matchAll(/(^|[\s(<])git -C (ROOT|REPO|WORK) ([a-z-]+)/g)];
      if (pointed.length > 0) {
        for (const call of pointed) {
          if (call[2] === "ROOT") expect(["rev-parse", "show", "archive", "ls-tree"]).toContain(call[3]);
        }
        continue;
      }
      expect(line).toMatch(/^\s*run_step (SNAP|REPO|WORK) /);
      expect(line).toMatch(/(^|[\s(<])git (init|remote|clone|checkout|commit|tag|push) /);
    }
    // Every ROOT verb is exercised by the canary: rev-parse, show, archive, ls-tree.
    const rootVerbs = new Set(
      code
        .split("\n")
        .flatMap((line) => [...line.matchAll(/(^|[\s(<])git -C ROOT ([a-z-]+)/g)])
        .map((call) => call[2]),
    );
    expect([...rootVerbs].sort()).toEqual(["archive", "ls-tree", "rev-parse", "show"]);
    expect(code).not.toMatch(/\bcd ROOT\b/);

    // Two pushes, to `public` only: main and the tag. No force, in any form.
    const pushes = [...code.matchAll(/(^|[\s(<])git push (\S+) (\S+)/g)];
    expect(pushes.map((push) => push[0].trimStart())).toEqual(["git push public main", "git push public TAG"]);
    expect(code).not.toMatch(/--force/);
    expect(code).not.toMatch(/(^|\s)-f(\s|$)/m);
  });

  test("--help exits 0 and prints the usage (flags, the environment variables, the exit codes)", () => {
    const run = runPublish(publishFrom(), ["--help"], gitTestEnv(makeScratch(), "set"));
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`usage: scripts/publish-snapshot.sh --remote <url> [--ref <ref>] [--identity "<Name <email>>"] [--init] [--push] [--help]`);
    for (
      const token of [
        "--remote <url>",
        "HERALD_PUBLIC_REMOTE",
        "--ref <ref>",
        `--identity "<Name <email>>"`,
        "HERALD_PUBLIC_IDENTITY",
        "--init",
        "--push",
        "--help",
      ]
    ) {
      expect(run.stdout).toContain(token);
    }
    expect(run.stdout).toContain("Exit codes: 0 pushed (or dry run ok), 1 refused, 2 usage error.");
  });

  test("--remote missing (flag and env), an unknown flag and a valueless flag are usage errors (exit 2) that create no temp dir", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");

    const missing = runPublish(publishFrom(), ["--init"], env);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain("--remote");

    const unknown = runPublish(publishFrom(), ["--remote", "unused", "--bogus"], env);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("unknown argument --bogus");

    const valuelessRemote = runPublish(publishFrom(), ["--remote"], env);
    expect(valuelessRemote.exitCode).toBe(2);
    expect(valuelessRemote.stderr).toContain("--remote needs a value");

    const valuelessRef = runPublish(publishFrom(), ["--remote", "unused", "--ref"], env);
    expect(valuelessRef.exitCode).toBe(2);
    expect(valuelessRef.stderr).toContain("--ref needs a value");

    const valuelessIdentity = runPublish(publishFrom(), ["--remote", "unused", "--identity"], env);
    expect(valuelessIdentity.exitCode).toBe(2);
    expect(valuelessIdentity.stderr).toContain("--identity needs a value");

    expect(publishTempDirs(tmp)).toEqual([]);
  });

  test("a malformed public identity (--identity or HERALD_PUBLIC_IDENTITY) is a usage error (exit 2) before anything is built", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");

    const malformed = ["No Brackets", "Name <not-an-email>", "Name <a@b> extra", " <a@b>", "Name <a b@c.d>"];
    const flagged = malformed.map((sample) => runPublish(publishFrom(), ["--remote", "unused", "--identity", sample], env));
    const fromEnv = runPublish(publishFrom(), ["--remote", "unused"], { ...env, HERALD_PUBLIC_IDENTITY: "nope at all" });

    for (const run of [...flagged, fromEnv]) {
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain(`must look like "Name <email>"`);
      expect(run.stdout).not.toMatch(/^ok /m);
    }
    // Validated before anything is built: no temp directory is left behind.
    expect(publishTempDirs(tmp)).toEqual([]);
  });

  test("--push without a public identity (--identity or HERALD_PUBLIC_IDENTITY) is a usage error (exit 2) before anything is built: no temp dir, the remote untouched", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");
    // The git-config identity IS set here: it must not be used for a push.
    const bare = makeBare(tmp, env);

    for (const args of [
      ["--push", "--ref", "HEAD", "--remote", bare],
      ["--init", "--push", "--ref", "HEAD", "--remote", bare],
    ]) {
      const run = runPublish(publishFrom(), args, env);
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain(
        '--push needs a public identity — give --identity "<Name <email>>" (or set HERALD_PUBLIC_IDENTITY); the release commit and tag are published under it',
      );
      expect(run.stderr).toContain("usage: scripts/publish-snapshot.sh");
      expect(run.stdout).not.toMatch(/^ok /m);
      expect(run.stdout).not.toContain("dry run");
    }
    // Refused at the arguments: nothing is built, nothing reaches the remote.
    expect(publishTempDirs(tmp)).toEqual([]);
    expect(git(bare, ["for-each-ref"], env)).toBe("");
  });

  test("--push with a malformed identity reports the malformed value, not the missing one: the malformed check runs first", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");

    const run = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", "unused", "--identity", "No Brackets"], env);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain(`must look like "Name <email>"`);
    expect(run.stderr).not.toContain("--push needs a public identity");
    expect(publishTempDirs(tmp)).toEqual([]);
  });

  test("the dry-run summary: without a public identity it names the git identity and says a push needs one; with a public identity it carries no such note", () => {
    const tmp = makeScratch();
    const bare = makeBare(tmp, gitTestEnv(tmp, "set"));

    // Without a public identity the preview still works, under the git-config
    // identity, and the summary says a push would need one.
    const plain = runPublish(publishFrom(), ["--init", "--ref", "HEAD", "--remote", bare], gitTestEnv(tmp, "set"));
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain(`  identity: ${TEST_IDENTITY}`);
    expect(plain.stdout).toMatch(/^  identity: .+\n  note:    dry run only — a push needs --identity "<Name <email>>" or HERALD_PUBLIC_IDENTITY$/m);

    // With one the summary is as before: no note line at all.
    const identified = runPublish(publishFrom(), ["--init", "--ref", "HEAD", "--remote", bare, "--identity", PUBLIC_IDENTITY], gitTestEnv(tmp, "set"));
    expect(identified.exitCode).toBe(0);
    expect(identified.stdout).toContain(`  identity: ${PUBLIC_IDENTITY}`);
    expect(identified.stdout).not.toMatch(/^  note:/m);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("HERALD_PUBLIC_REMOTE stands in for --remote; an unknown --ref is refused with exit 1", () => {
    const tmp = makeScratch();
    const env = { ...gitTestEnv(tmp, "set"), HERALD_PUBLIC_REMOTE: "unused-for-an-unknown-ref" };

    const run = runPublish(publishFrom(), ["--ref", "no-such-ref-for-the-test"], env);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("no-such-ref-for-the-test");
    expect(publishTempDirs(tmp)).toEqual([]);
  });

  test("dry run --init: one commit, one annotated tag, the tree of the private checkout, nothing pushed; the temp dir is kept and named", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");
    const bare = makeBare(tmp, env);
    const tag = `v${packageVersion}`;
    const subject = expectedReleaseSubject();

    const run = runPublish(publishFrom(), ["--init", "--ref", "HEAD", "--remote", bare], env);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toMatch(/^dry run — nothing was pushed$/m);
    expect(run.stdout).toContain(`  remote:  ${bare}`);

    // Kept for inspection: the path is printed and lands under TMPDIR.
    const kept = /^kept: (.+)$/m.exec(run.stdout)?.[1];
    expect(kept).toBeDefined();
    expect(kept!.startsWith(`${tmp}/herald-publish.`)).toBe(true);
    expect(publishTempDirs(tmp)).toEqual([kept!.slice(tmp.length + 1)]);
    const repo = join(kept!, "repo");

    expect(git(repo, ["rev-list", "--count", "HEAD"], env)).toBe("1");
    expect(git(repo, ["branch", "--show-current"], env)).toBe("main");
    expect(git(repo, ["tag", "-l"], env)).toBe(tag);
    expect(git(repo, ["cat-file", "-t", tag], env)).toBe("tag");
    expect(git(repo, ["log", "-1", "--format=%s"], env)).toBe(subject);
    expect(git(repo, ["tag", "-l", "--format=%(contents:subject)"], env)).toBe(subject);
    expect(git(repo, ["remote", "get-url", "public"], env)).toBe(bare);

    // Without an override the release is made under the test git identity:
    // the commit's author and committer and the tag's tagger, all of them.
    const ids = identities(repo, env);
    expect(ids.author).toBe(TEST_IDENTITY);
    expect(ids.committer).toBe(TEST_IDENTITY);
    expect(ids.tagger).toBe(TEST_IDENTITY);
    expect(run.stdout).toContain(`  identity: ${TEST_IDENTITY}`);

    // A dry run under the git identity says a push needs a public one.
    expect(run.stdout).toMatch(/^  note:    dry run only — a push needs --identity "<Name <email>>" or HERALD_PUBLIC_IDENTITY$/m);

    // The published tree is exactly the tree of the private checkout's HEAD.
    const checkoutTree = git(publicationSource(), ["ls-tree", "-r", "HEAD"], env);
    expect(git(repo, ["ls-tree", "-r", "HEAD"], env)).toBe(checkoutTree);
    expect(git(bare, ["for-each-ref"], env)).toBe("");

    // The summary names the ids and the size of the tree it built.
    const commitId = git(repo, ["rev-parse", "HEAD"], env);
    const tagId = git(repo, ["rev-parse", tag], env);
    expect(tagId).not.toBe(commitId); // annotated: the tag is its own object
    expect(run.stdout).toContain(`  commit:  ${commitId} ${subject}`);
    expect(run.stdout).toContain(`  tag:     ${tag} (${tagId})`);
    const files = checkoutTree.split("\n").length;
    const bytes = git(publicationSource(), ["ls-tree", "-r", "-l", "HEAD"], env)
      .split("\n")
      .map((line) => Number(line.split(/\s+/)[3]))
      .reduce((sum, size) => sum + size, 0);
    expect(run.stdout).toContain(`  tree:    ${files} files, ${bytes} bytes`);

    // A commit that reached the remote without its tag (a push cut in half):
    // the next run does not commit again, it tags the commit already there.
    git(repo, ["push", "--quiet", bare, "main"], env);
    const again = runPublish(publishFrom(), ["--ref", "HEAD", "--remote", bare, "--push", "--identity", PUBLIC_IDENTITY], env);
    expect(again.exitCode).toBe(0);
    // That push carries the "already carried" note and never the dry-run one.
    expect(again.stdout).toMatch(/^  note:    the public main already carried this tree/m);
    expect(again.stdout).not.toMatch(/^  note:    dry run only/m);
    expect(git(bare, ["rev-list", "--count", "main"], env)).toBe("1");
    expect(git(bare, ["tag", "-l"], env)).toBe(tag);
    expect(git(bare, ["rev-parse", `${tag}^{commit}`], env)).toBe(commitId);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("--push --init: the bare repository gets main and the annotated tag; a re-run of the same version is refused", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "set");
    const bare = makeBare(tmp, env);
    const tag = `v${packageVersion}`;

    const run = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", bare, "--identity", PUBLIC_IDENTITY], env);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`pushed main and ${tag} to ${bare}`);
    // A push never carries the dry-run note — the summary keys it on the dry
    // run itself, not only on the missing identity.
    expect(run.stdout).not.toMatch(/^  note:    dry run only/m);
    expect(publishTempDirs(tmp)).toEqual([]); // a push leaves nothing behind

    expect(git(bare, ["rev-parse", "--verify", "refs/heads/main"], env)).toMatch(/^[0-9a-f]{40}$/);
    expect(git(bare, ["cat-file", "-t", tag], env)).toBe("tag");
    expect(git(bare, ["log", "-1", "--format=%s", "main"], env)).toBe(expectedReleaseSubject());
    expect(git(bare, ["ls-tree", "-r", "main"], env)).toBe(git(publicationSource(), ["ls-tree", "-r", "HEAD"], env));
    const first = git(bare, ["rev-parse", "main"], env);

    // The version is on the remote already: refused, and the remote untouched.
    const again = runPublish(publishFrom(), ["--ref", "HEAD", "--remote", bare, "--push", "--identity", PUBLIC_IDENTITY], env);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain(`${tag} is already published`);
    expect(git(bare, ["rev-parse", "main"], env)).toBe(first);
    expect(git(bare, ["tag", "-l"], env)).toBe(tag);
    expect(publishTempDirs(tmp)).toEqual([]);
  }, PUBLISH_TEST_TIMEOUT_MS);

  // The dry-run path of the identity rule: without a git identity even a
  // preview is refused before anything is built. (A `--push` without identity
  // never reaches this refusal — it is the usage error of the test above.)
  test("git identity unset on a dry run without a public identity: refused with exit 1 before anything is built, nothing pushed", () => {
    const tmp = makeScratch();
    const env = gitTestEnv(tmp, "unset");
    const bare = makeBare(tmp, env);

    const run = runPublish(publishFrom(), ["--init", "--ref", "HEAD", "--remote", bare], env);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("user.name");
    expect(run.stderr).toContain("user.email");
    expect(run.stdout).not.toMatch(/^ok /m);
    expect(git(bare, ["for-each-ref"], env)).toBe("");
    expect(publishTempDirs(tmp)).toEqual([]);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("HERALD_PUBLIC_IDENTITY: the commit and the tag carry exactly the public identity, the git config identity is not needed and nothing is written to any config", () => {
    const tmp = makeScratch();
    const env = { ...gitTestEnv(tmp, "set"), HERALD_PUBLIC_IDENTITY: PUBLIC_IDENTITY };
    const bare = makeBare(tmp, env);
    const gitconfigBefore = readFileSync(join(tmp, "gitconfig"), "utf8");

    const run = runPublish(publishFrom(), ["--init", "--ref", "HEAD", "--remote", bare], env);
    expect(run.exitCode).toBe(0);
    const kept = /^kept: (.+)$/m.exec(run.stdout)?.[1];
    expect(kept).toBeDefined();
    const repo = join(kept!, "repo");
    const ids = identities(repo, env);
    expect(ids.author).toBe(PUBLIC_IDENTITY);
    expect(ids.committer).toBe(PUBLIC_IDENTITY);
    expect(ids.tagger).toBe(PUBLIC_IDENTITY);
    expect(run.stdout).toContain(`  identity: ${PUBLIC_IDENTITY}`);

    // A dry run with a public identity carries no "a push needs one" note.
    expect(run.stdout).not.toMatch(/^  note:/m);

    // The override is never written to a git config: the caller's global
    // config is untouched and the release repository's own config does not
    // carry it either.
    const gitconfigAfter = readFileSync(join(tmp, "gitconfig"), "utf8");
    expect(gitconfigAfter).toBe(gitconfigBefore);
    expect(gitconfigAfter).not.toContain("public-maintainer");
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain("public-maintainer");
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("the public identity replaces the git identity entirely: with no git config identity the release is still made, pushed, and carries only the public identity", () => {
    const tmp = makeScratch();
    const env = { ...gitTestEnv(tmp, "unset"), HERALD_PUBLIC_IDENTITY: PUBLIC_IDENTITY };
    const bare = makeBare(tmp, env);

    const run = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", bare], env);
    expect(run.exitCode).toBe(0);
    const ids = identities(bare, env);
    expect(ids.author).toBe(PUBLIC_IDENTITY);
    expect(ids.committer).toBe(PUBLIC_IDENTITY);
    expect(ids.tagger).toBe(PUBLIC_IDENTITY);
    expect(publishTempDirs(tmp)).toEqual([]);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("--identity wins over HERALD_PUBLIC_IDENTITY", () => {
    const tmp = makeScratch();
    const flagIdentity = "Flag Identity <flag-identity@example.invalid>";
    const env = { ...gitTestEnv(tmp, "set"), HERALD_PUBLIC_IDENTITY: PUBLIC_IDENTITY };
    const bare = makeBare(tmp, env);

    const run = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", bare, "--identity", flagIdentity], env);
    expect(run.exitCode).toBe(0);
    const ids = identities(bare, env);
    expect(ids.author).toBe(flagIdentity);
    expect(ids.committer).toBe(flagIdentity);
    expect(ids.tagger).toBe(flagIdentity);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("CHANGELOG/version mismatch: exit 1, nothing pushed; the fixed ref appends a second commit and tag", () => {
    const tmp = makeScratch();
    const fixture = releases(tmp);
    const bare = makeBare(tmp, fixture.env);
    const script = join(fixture.dir, "scripts", "publish-snapshot.sh");

    const first = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(first.exitCode).toBe(0);
    const firstCommit = git(bare, ["rev-parse", "main"], fixture.env);

    // package.json names the next version, the CHANGELOG does not: refused
    // before any snapshot is built, and the remote is exactly as it was.
    const mismatch = runPublish(script, ["--ref", fixture.mismatch, "--remote", bare, "--push", "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.stderr).toContain(`add a CHANGELOG entry for ${nextVersion} first`);
    expect(mismatch.stdout).not.toMatch(/^ok /m);
    expect(git(bare, ["rev-parse", "main"], fixture.env)).toBe(firstCommit);
    expect(git(bare, ["tag", "-l"], fixture.env)).toBe(`v${packageVersion}`);

    // With the CHANGELOG entry the same kind of ref becomes the second
    // release: one more commit on top of the first, one more tag.
    const second = runPublish(script, ["--ref", fixture.release, "--remote", bare, "--push", "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain(`pushed main and v${nextVersion} to ${bare}`);
    expect(git(bare, ["rev-list", "--count", "main"], fixture.env)).toBe("2");
    expect(git(bare, ["tag", "-l", "--sort=version:refname"], fixture.env)).toBe(`v${packageVersion}\nv${nextVersion}`);
    expect(git(bare, ["rev-parse", `v${packageVersion}^{commit}`], fixture.env)).toBe(firstCommit);
    expect(git(bare, ["rev-parse", "main^"], fixture.env)).toBe(firstCommit);
    expect(git(bare, ["log", "-1", "--format=%s", "main"], fixture.env)).toBe(`herald ${nextVersion} — A docs change.`);
    expect(git(bare, ["tag", "-l", "--format=%(contents:subject)", `v${nextVersion}`], fixture.env)).toBe(`herald ${nextVersion} — A docs change.`);
    expect(git(bare, ["ls-tree", "-r", "main"], fixture.env)).toBe(git(fixture.dir, ["ls-tree", "-r", fixture.release], fixture.env));
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("a red hygiene test in the snapshot stops the publication: exit 1, nothing committed or pushed", () => {
    const tmp = makeScratch();
    const fixture = releases(tmp);
    const bare = makeBare(tmp, fixture.env);
    const script = join(fixture.dir, "scripts", "publish-snapshot.sh");

    const run = runPublish(script, ["--init", "--push", "--ref", fixture.leaky, "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toMatch(/^FAIL 3\. bun test \.\/test\/examples\.test\.ts$/m);
    expect(run.stdout).toContain("leak.txt");
    expect(run.stdout).not.toMatch(/^(ok   [4-9]|pushed)/m);
    expect(git(bare, ["for-each-ref"], fixture.env)).toBe("");
    expect(publishTempDirs(tmp)).toEqual([]);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("a tracked file the snapshot's own .gitignore would hide is refused: the release tree is the commit's tree exactly", () => {
    const tmp = makeScratch();
    const fixture = releases(tmp);
    const bare = makeBare(tmp, fixture.env);
    const script = join(fixture.dir, "scripts", "publish-snapshot.sh");

    const run = runPublish(script, ["--init", "--push", "--ref", fixture.ignored, "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("staged tree is not the tree");
    expect(run.stdout).toMatch(/^ok   5\. git remote add public <remote>$/m);
    expect(run.stdout).not.toMatch(/^(ok   [6-9]|pushed)/m);
    expect(git(bare, ["for-each-ref"], fixture.env)).toBe("");
    expect(publishTempDirs(tmp)).toEqual([]);
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("the release headline comes from the CHANGELOG section body: a ### lists-only section falls back to the heading text, a bullet lead is stripped of its dash, CRLF line ends change nothing", () => {
    const tmp = makeScratch();
    const fixture = releases(tmp);
    const bare = makeBare(tmp, fixture.env);
    const script = join(fixture.dir, "scripts", "publish-snapshot.sh");

    // Third release: its CHANGELOG section is only `###` lists — the headline
    // falls back to the heading text after the dash.
    const third = runPublish(script, ["--init", "--push", "--ref", fixture.listsOnly, "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(third.exitCode).toBe(0);
    expect(git(bare, ["log", "-1", "--format=%s", "main"], fixture.env)).toBe(`herald ${thirdVersion} — 2026-12-19`);
    expect(git(bare, ["tag", "-l", "--format=%(contents:subject)"], fixture.env)).toBe(`herald ${thirdVersion} — 2026-12-19`);

    // Fourth release: its section lead is a bullet — the headline is the
    // bullet's text without the `- `; the `###` subsection is skipped. (Two
    // tags exist now, so the tag subject is read from its ref, not from
    // `tag -l`, which would print one line per tag.)
    const fourth = runPublish(script, ["--push", "--ref", fixture.bullet, "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(fourth.exitCode).toBe(0);
    expect(git(bare, ["log", "-1", "--format=%s", "main"], fixture.env)).toBe(`herald ${fourthVersion} — Cron failures are reported in chat.`);
    expect(git(bare, ["tag", "-l", "--format=%(contents:subject)", `v${fourthVersion}`], fixture.env)).toBe(`herald ${fourthVersion} — Cron failures are reported in chat.`);
    expect(git(bare, ["rev-list", "--count", "main"], fixture.env)).toBe("2");
    expect(git(bare, ["tag", "-l", "--sort=version:refname"], fixture.env)).toBe(`v${thirdVersion}\nv${fourthVersion}`);

    // Fifth release: the CHANGELOG carries CRLF line ends — the `\r` of the
    // blank line after the heading is not the lead; the headline is the
    // section's lead line, as with LF.
    const fifth = runPublish(script, ["--push", "--ref", fixture.crlf, "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(fifth.exitCode).toBe(0);
    expect(git(bare, ["log", "-1", "--format=%s", "main"], fixture.env)).toBe(`herald ${fifthVersion} — A CRLF changelog still has a headline.`);
    expect(git(bare, ["tag", "-l", "--format=%(contents:subject)", `v${fifthVersion}`], fixture.env)).toBe(`herald ${fifthVersion} — A CRLF changelog still has a headline.`);
    expect(git(bare, ["rev-list", "--count", "main"], fixture.env)).toBe("3");
  }, PUBLISH_TEST_TIMEOUT_MS);

  test("the CHANGELOG is read by path inside awk — never piped into it: under `set -o pipefail` an awk that exits early could SIGPIPE the writer once the file outgrows the pipe buffer", () => {
    // The usage text and the comments are dropped: the pin is on the code.
    const code = readFileSync(publishScript, "utf8")
      .replace(/cat <<'USAGE'\n[\s\S]*?\nUSAGE\n/, "")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(code).not.toContain("| awk");
    // Every awk of the script reads a file: both CHANGELOG extractions — the
    // top released heading and the headline — and the tree listing of the
    // summary take their operand by path.
    expect(code).toContain(`HEADING="$(awk '/^## \\[Unreleased\\]/ {next} /^## \\[/ {print; exit}' "$CHANGELOG_FILE")"`);
    expect(code).toContain(`in_section && /[^ \\t]/ { print; exit }\n' "$CHANGELOG_FILE")"`);
    expect(code).toContain(`END {print files, bytes}' "$TREE_FILE")"`);
    // The files the rules read are the committed bytes, written before they run.
    expect(code.indexOf('>"$CHANGELOG_FILE"')).toBeGreaterThan(-1);
    expect(code.indexOf('>"$CHANGELOG_FILE"')).toBeLessThan(code.indexOf(`HEADING="$(awk `));
    expect(code.indexOf('>"$TREE_FILE"')).toBeLessThan(code.indexOf(`END {print files, bytes}' "$TREE_FILE"`));
  });

  test("a CHANGELOG.md whose released history is larger than any pipe buffer still publishes: the bulk sits below the top released heading, and the dry run reaches its summary with the right subject", () => {
    const tmp = makeScratch();
    const fixture = releases(tmp);
    const bare = makeBare(tmp, fixture.env);
    const script = join(fixture.dir, "scripts", "publish-snapshot.sh");
    const changelog = readFileSync(join(fixture.dir, "CHANGELOG.md"), "utf8");

    // Both extraction rules exit at the top released heading (the heading rule
    // there, the headline rule a few lines later), and the published history
    // below it is larger than any pipe buffer: a `printf … | awk` still has
    // the bulk to write when awk exits — the writer takes SIGPIPE and the
    // pipeline fails under `set -o pipefail` (exit 141). The fixture pins the
    // shape, not just the size: the bulk must sit below the exit point.
    const headingOffset = changelog.indexOf(`## [${sixthVersion}]`);
    expect(headingOffset).toBeGreaterThan(0);
    expect(headingOffset).toBeLessThan(16 * 1024);
    expect(Buffer.byteLength(changelog) - headingOffset).toBeGreaterThan(300 * 1024);
    expect(changelog.endsWith("- Older release filler entry 3999: the published history, nothing to extract here.\n")).toBe(true);

    // The first release fills the remote; the big one is the release after it,
    // cloned from the remote like every release after the first.
    const first = runPublish(publishFrom(), ["--init", "--push", "--ref", "HEAD", "--remote", bare, "--identity", PUBLIC_IDENTITY], fixture.env);
    expect(first.exitCode).toBe(0);

    const run = runPublish(script, ["--ref", fixture.big, "--remote", bare], fixture.env);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).not.toContain("unexpected failure");
    expect(run.stdout).toMatch(/^dry run — nothing was pushed$/m);
    const subject = `herald ${sixthVersion} — A CHANGELOG larger than any pipe buffer still has a headline.`;
    const kept = /^kept: (.+)$/m.exec(run.stdout)?.[1];
    expect(kept).toBeDefined();
    const repo = join(kept!, "repo");
    expect(git(repo, ["log", "-1", "--format=%s"], fixture.env)).toBe(subject);
    expect(git(repo, ["tag", "-l", "--format=%(contents:subject)", `v${sixthVersion}`], fixture.env)).toBe(subject);
    const commitId = git(repo, ["rev-parse", "HEAD"], fixture.env);
    expect(run.stdout).toContain(`  commit:  ${commitId} ${subject}`);
    expect(git(repo, ["rev-list", "--count", "HEAD"], fixture.env)).toBe("2");

    // The bytes the rules read are the committed CHANGELOG.md — kept with the
    // work directory of a dry run, available for inspection.
    expect(readFileSync(join(kept!, "changelog.md"), "utf8")).toBe(changelog);

    // A dry run pushes nothing: the remote still holds the first release only.
    expect(git(bare, ["rev-list", "--count", "main"], fixture.env)).toBe("1");
    expect(git(bare, ["tag", "-l"], fixture.env)).toBe(`v${packageVersion}`);
  }, PUBLISH_TEST_TIMEOUT_MS);
});
