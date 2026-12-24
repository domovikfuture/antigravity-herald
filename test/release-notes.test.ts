// scripts/release-notes.sh (release workflow helper): a `v<version>` tag push
// needs two strings from CHANGELOG.md — the release title, by the same rule as
// the release commit subject of scripts/publish-snapshot.sh, and the version's
// section body as the release notes. The tests hold the script to its
// contract: bash 3.2, the changelog found from the script's own path (any
// cwd), read by path (never piped into awk), CRLF-safe, writing nothing and
// running no git. The cheap paths run for real: usage, refusals, a fixture
// tree, and every released section of the real CHANGELOG.md against helpers
// that re-implement the rules in TypeScript, independent of the script.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const script = join(repoRoot, "scripts", "release-notes.sh");
const source = readFileSync(script, "utf8");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type RunResult = { exitCode: number; stdout: string; stderr: string };

function spawnScript(scriptPath: string, args: string[], cwd: string): RunResult {
  const result = Bun.spawnSync(["/bin/bash", scriptPath, ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function run(args: string[], cwd: string = repoRoot): RunResult {
  return spawnScript(script, args, cwd);
}

/** A throwaway checkout: a copy of the script plus (unless null) a CHANGELOG.md. */
function makeTree(changelog: string | null): string {
  const tmp = makeTempDir("herald-release-notes-");
  const tree = join(tmp, "tree");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  copyFileSync(script, join(tree, "scripts", "release-notes.sh"));
  if (changelog !== null) {
    writeFileSync(join(tree, "CHANGELOG.md"), changelog);
  }
  return tree;
}

/** Runs the COPY from the unrelated tmp dir: the script must find the changelog by its own path. */
function runCopy(tree: string, args: string[]): RunResult {
  return spawnScript(join(tree, "scripts", "release-notes.sh"), args, dirname(tree));
}

/** Lines that are not comments and not the usage heredoc (the code the shell runs). */
function codeLines(text: string): string[] {
  const lines: string[] = [];
  let inUsage = false;
  for (const line of text.split("\n")) {
    if (line.includes("<<'USAGE'")) {
      inUsage = true;
      continue;
    }
    if (line === "USAGE") {
      inUsage = false;
      continue;
    }
    if (inUsage || /^\s*#/.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

// --------------------------------------------------------------------------- //
// The two rules, re-implemented in TypeScript from the changelog lines,
// independent of the script. The headline: the first non-blank line after the
// heading, before the next `## [` or the first `###`, with a leading `- `
// stripped and trimmed; when there is none, the heading text after the
// bracketed version with a leading dash stripped and trimmed. The body: the
// lines after the heading up to the next `## [` heading, trailing blank lines
// dropped.
// --------------------------------------------------------------------------- //

const stripBullet = (line: string): string =>
  line.replace(/^[ \t]*-[ \t]+/, "").replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");

const headingTextAfterDash = (text: string): string =>
  text.replace(/^[ \t]*(-|—|–)[ \t]*/, "").replace(/[ \t]+$/, "");

function headingIndex(lines: string[], version: string): number {
  return lines.findIndex((line) => line.startsWith(`## [${version}]`));
}

function expectedSubject(lines: string[], version: string): string {
  const index = headingIndex(lines, version);
  if (index === -1) throw new Error(`no ## [${version}] heading`);
  const match = /^## \[([^\]]+)\](.*)$/.exec(lines[index]);
  let headline = "";
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## [") || lines[i].startsWith("###")) break;
    if (lines[i].trim() !== "") {
      headline = stripBullet(lines[i]);
      break;
    }
  }
  if (headline === "") {
    headline = headingTextAfterDash(match?.[2] ?? "");
  }
  return headline === "" ? `herald ${version}` : `herald ${version} — ${headline}`;
}

function expectedBody(lines: string[], version: string): string {
  const index = headingIndex(lines, version);
  if (index === -1) throw new Error(`no ## [${version}] heading`);
  const body: string[] = [];
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## [")) break;
    body.push(lines[i]);
  }
  while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();
  return body.length === 0 ? "" : `${body.join("\n")}\n`;
}

// The fixture: a lead line, a lists-only section, a bullet lead in a heading
// without a dash, an older section below newer ones, and a last section with
// the exact version `0.1.10` (`0.1.1` must not match it). The file ends with
// its final newline plus three trailing blank lines.
const FIXTURE = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "",
  "- Not released yet.",
  "",
  "## [2.0.0] — 2027-01-01",
  "",
  "Lead line of 2.0.0.",
  "",
  "### Added",
  "",
  "- One.",
  "- Two.",
  "",
  "### Fixed",
  "",
  "- Three.",
  "",
  "## [2.1.0] — 2027-02-02",
  "",
  "### Changed",
  "",
  "- Lists only, no lead.",
  "",
  "## [2.2.0]",
  "",
  "- Bullet headline.",
  "",
  "- Body of the bullet release.",
  "",
  "## [1.0.0] — 2026-01-01",
  "",
  "Old lead.",
  "",
  "### Fixed",
  "",
  "- Old fix.",
  "",
  "## [0.1.10] — 2025-01-01",
  "",
  "Ten patches.",
].join("\n");
const FIXTURE_FILE = `${FIXTURE}\n\n\n\n`;
const FIXTURE_CRLF = FIXTURE_FILE.replace(/\n/g, "\r\n");
// 3.0.0: a section whose body is nothing but two blank lines.
const FIXTURE_EMPTY_TAIL = `${FIXTURE_FILE}\n## [3.0.0] — 2027-03-03\n\n\n`;

describe("scripts/release-notes.sh — shell compatibility", () => {
  test("exists, is executable and starts with the bash 3.2 preamble", () => {
    expect(statSync(script).mode & 0o111).toBe(0o111);
    expect(source.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(source).toContain("set -euo pipefail");
  });

  test("parses under /bin/bash (3.2 on macOS), uses no bash-4-only syntax and locates ROOT from its own path", () => {
    const check = Bun.spawnSync(["/bin/bash", "-n", script], { stdout: "pipe", stderr: "pipe" });
    expect(check.exitCode).toBe(0);
    expect(check.stderr.toString()).toBe("");
    const code = codeLines(source).join("\n");
    for (const bash4Only of [/\bdeclare\s+-A\b/, /\bmapfile\b/, /\breadarray\b/, /\$\{[A-Za-z_]+(,,|\^\^)\}/, /\|&/, /;;&/, /&>>/]) {
      expect(bash4Only.test(code)).toBe(false);
    }
    expect(code).toContain('ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"');
  });
});

describe("scripts/release-notes.sh — usage", () => {
  test("--help and -h exit 0 with the usage on stdout and nothing on stderr", () => {
    const scratch = makeTempDir("herald-release-notes-help-");
    for (const args of [["--help"], ["-h"]]) {
      const result = run(args, scratch);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.startsWith("usage: scripts/release-notes.sh (--subject <version> | <version>) [--help]\n")).toBe(true);
      expect(result.stdout).toContain("--subject");
      expect(result.stdout).toContain("Exit codes: 0 ok, 1 refused, 2 usage error.");
    }
  });

  test("usage errors exit 2 with nothing on stdout and write nothing into their cwd", () => {
    const scratch = makeTempDir("herald-release-notes-usage-");
    const runs: Array<{ args: string[]; message: string; usage: boolean }> = [
      { args: [], message: "a version is required", usage: false },
      { args: ["--subject"], message: "--subject needs a value", usage: false },
      { args: ["--subject", ""], message: "--subject needs a value", usage: false },
      { args: ["--bogus"], message: "unknown argument --bogus", usage: true },
      { args: ["-x"], message: "unknown argument -x", usage: true },
      { args: ["--subject", "1.0.0", "extra"], message: "unexpected argument extra", usage: true },
      { args: ["1.0.0", "1.0.1"], message: "unexpected argument 1.0.1", usage: true },
    ];
    for (const { args, message, usage } of runs) {
      const result = run(args, scratch);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`error: ${message}`);
      if (usage) {
        expect(result.stderr).toContain("usage: scripts/release-notes.sh");
      }
    }
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("scripts/release-notes.sh — the real CHANGELOG", () => {
  const changelogText = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
  const changelogLines = changelogText.split("\n");
  const versions: string[] = [];
  for (const line of changelogLines) {
    const match = /^## \[([^\]]+)\]/.exec(line);
    if (match && match[1] !== "Unreleased") versions.push(match[1]);
  }

  test("--subject 0.1.0 prints exactly the immutable title of the first released section", () => {
    const result = run(["--subject", "0.1.0"], makeTempDir("herald-release-notes-real-"));
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("herald 0.1.0 — First public release.\n");
  });

  test("every released section: --subject matches expectedSubject and <version> matches expectedBody", () => {
    expect(versions.length).toBeGreaterThanOrEqual(3);
    for (const version of versions) {
      const subject = run(["--subject", version]);
      expect(subject.exitCode).toBe(0);
      expect(subject.stderr).toBe("");
      expect(subject.stdout).toBe(`${expectedSubject(changelogLines, version)}\n`);
      const body = run([version]);
      expect(body.exitCode).toBe(0);
      expect(body.stderr).toBe("");
      expect(body.stdout).toBe(expectedBody(changelogLines, version));
    }
  });

  test("the package.json version is released and its title is the subject rule's (the next release title)", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    expect(versions).toContain(pkg.version);
    const result = run(["--subject", pkg.version]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${expectedSubject(changelogLines, pkg.version)}\n`);
  });

  test("Unreleased is refused in both forms", () => {
    for (const args of [["Unreleased"], ["--subject", "Unreleased"]]) {
      const result = run(args);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unreleased is not a released version");
    }
  });

  test("an unknown version is refused in both forms", () => {
    for (const args of [["9.9.9"], ["--subject", "9.9.9"]]) {
      const result = run(args);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("error: CHANGELOG.md has no ## [9.9.9] section");
    }
  });
});

describe("scripts/release-notes.sh — fixtures (a copied script + a fixture CHANGELOG.md)", () => {
  test("2.0.0: title from the lead line; the body keeps the leading blank and the ### groups and stops at the next heading", () => {
    const tree = makeTree(FIXTURE_FILE);
    const subject = runCopy(tree, ["--subject", "2.0.0"]);
    expect(subject.exitCode).toBe(0);
    expect(subject.stdout).toBe("herald 2.0.0 — Lead line of 2.0.0.\n");
    const body = runCopy(tree, ["2.0.0"]);
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toBe("\nLead line of 2.0.0.\n\n### Added\n\n- One.\n- Two.\n\n### Fixed\n\n- Three.\n");
  });

  test("2.1.0 lists only (title from the heading date); 2.2.0 has a bullet lead in title and body", () => {
    const tree = makeTree(FIXTURE_FILE);
    const subjectListsOnly = runCopy(tree, ["--subject", "2.1.0"]);
    expect(subjectListsOnly.exitCode).toBe(0);
    expect(subjectListsOnly.stdout).toBe("herald 2.1.0 — 2027-02-02\n");
    const subjectBullet = runCopy(tree, ["--subject", "2.2.0"]);
    expect(subjectBullet.exitCode).toBe(0);
    expect(subjectBullet.stdout).toBe("herald 2.2.0 — Bullet headline.\n");
    const body = runCopy(tree, ["2.2.0"]);
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toBe("\n- Bullet headline.\n\n- Body of the bullet release.\n");
  });

  test("1.0.0: an older section below newer ones is found", () => {
    const tree = makeTree(FIXTURE_FILE);
    const subject = runCopy(tree, ["--subject", "1.0.0"]);
    expect(subject.exitCode).toBe(0);
    expect(subject.stdout).toBe("herald 1.0.0 — Old lead.\n");
    const body = runCopy(tree, ["1.0.0"]);
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toBe("\nOld lead.\n\n### Fixed\n\n- Old fix.\n");
  });

  test("0.1.10: the last section, exact bracket match (0.1.1 is refused), trailing blank lines dropped", () => {
    const tree = makeTree(FIXTURE_FILE);
    const body = runCopy(tree, ["0.1.10"]);
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toBe("\nTen patches.\n");
    const subject = runCopy(tree, ["--subject", "0.1.10"]);
    expect(subject.exitCode).toBe(0);
    expect(subject.stdout).toBe("herald 0.1.10 — Ten patches.\n");
    const refused = runCopy(tree, ["--subject", "0.1.1"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("CHANGELOG.md has no ## [0.1.1] section");
  });

  test("CRLF: byte-identical output to the LF fixture, no \\r anywhere", () => {
    const tree = makeTree(FIXTURE_CRLF);
    const runs: Array<[string[], string]> = [
      [["--subject", "2.0.0"], "herald 2.0.0 — Lead line of 2.0.0.\n"],
      [["2.0.0"], "\nLead line of 2.0.0.\n\n### Added\n\n- One.\n- Two.\n\n### Fixed\n\n- Three.\n"],
      [["--subject", "2.1.0"], "herald 2.1.0 — 2027-02-02\n"],
      [["--subject", "2.2.0"], "herald 2.2.0 — Bullet headline.\n"],
      [["2.2.0"], "\n- Bullet headline.\n\n- Body of the bullet release.\n"],
      [["0.1.10"], "\nTen patches.\n"],
      [["--subject", "0.1.10"], "herald 0.1.10 — Ten patches.\n"],
    ];
    for (const [args, stdout] of runs) {
      const result = runCopy(tree, args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(stdout);
      expect(result.stdout).not.toContain("\r");
    }
  });

  test("--subject=2.0.0 (the = form) is the space form", () => {
    const tree = makeTree(FIXTURE_FILE);
    const result = runCopy(tree, ["--subject=2.0.0"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("herald 2.0.0 — Lead line of 2.0.0.\n");
  });

  test("3.0.0: an empty section prints zero bytes; its title falls back to the heading date", () => {
    const tree = makeTree(FIXTURE_EMPTY_TAIL);
    const body = runCopy(tree, ["3.0.0"]);
    expect(body.exitCode).toBe(0);
    expect(body.stderr).toBe("");
    expect(body.stdout).toBe("");
    const subject = runCopy(tree, ["--subject", "3.0.0"]);
    expect(subject.exitCode).toBe(0);
    expect(subject.stdout).toBe("herald 3.0.0 — 2027-03-03\n");
  });

  test("a tree without CHANGELOG.md is refused", () => {
    const tree = makeTree(null);
    const result = runCopy(tree, ["--subject", "2.0.0"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("CHANGELOG.md is missing next to scripts/");
  });

  test("nothing is ever written: the tree lists identically before and after reads and a refusal", () => {
    const tree = makeTree(FIXTURE_FILE);
    const before = listing(tree);
    expect(runCopy(tree, ["--subject", "2.0.0"]).exitCode).toBe(0);
    expect(runCopy(tree, ["2.0.0"]).exitCode).toBe(0);
    expect(runCopy(tree, ["9.9.9"]).exitCode).toBe(1);
    expect(listing(tree)).toEqual(before);
  });
});

/** Recursive relative listing of a tree, sorted. */
function listing(root: string): string[] {
  const paths: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), relative);
      } else {
        paths.push(relative);
      }
    }
  };
  walk(root, "");
  return paths.sort();
}

describe("scripts/release-notes.sh — the headline rule is the publish script's", () => {
  test("the awk headline rules, the CRLF strip and a by-path read are pinned in the code", () => {
    const code = codeLines(source).join("\n");
    expect(code).toContain('index($0, "## [" version "]") == 1 { in_section = 1; next }');
    expect(code).toContain("in_section && /^## \\[/ { exit }");
    expect(code).toContain("in_section && /^###/ { exit }");
    expect(code).toContain("in_section && /[^ \\t]/ { print; exit }");
    expect(code).toContain('{ sub(/\\r$/, "") }');
    // The changelog is read by path inside awk — never piped into it: under
    // `set -o pipefail` an awk that exits early could SIGPIPE the writer once
    // the file outgrows the pipe buffer.
    expect(code).not.toContain("| awk");
  });
});
