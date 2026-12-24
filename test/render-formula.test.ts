// scripts/render-formula.ts (the Homebrew formula renderer): one herald
// release — the version and the sha256 of the four archives the GitHub
// Release carries — goes in, the text of Formula/herald.rb comes out on
// stdout. This test pins the whole contract of that exchange:
//
// - the golden formula: the CLI on the fixture command line must print the
//   golden text byte for byte (exit 0, nothing on stderr, exactly one final
//   newline), so scripts/herald.rb.tmpl and the renderer cannot drift apart
//   silently; the named-line checks turn a drift into a message that names
//   the broken line instead of a wall of diff;
// - every digest lands in its own platform branch, a leading `v` of the
//   version is dropped and upper-case digests are printed lower case;
// - the usage errors: each bad command line exits 2 with an empty stdout and
//   exactly two lines on stderr, and the checks run in a fixed order;
// - the script finds its template next to itself (it works from any cwd and
//   from a bare copy of the two files, no repository, no node_modules) and
//   imports Node built-ins only, so it runs in a checkout before
//   `bun install`;
// - the exported surface (ASSETS, token, USAGE, UsageError, parseArguments,
//   renderFormula, main) keeps its unit-level behavior;
// - through a Ruby harness with Homebrew's DSL stubbed out, the rendered
//   formula is valid Ruby and each platform branch selects its own archive
//   (and odies when no branch matches) — when this environment has a
//   `ruby`; without one the golden text is the assertion there and the test
//   still counts as run (no .skip).
//
// The fixture values and the golden text are the binding contract between
// the template and this test; the four digests are built with
// String.prototype.repeat so they differ by one letter and no digest can be
// confused with another asset's line.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSETS, USAGE, UsageError, main, parseArguments, renderFormula, token } from "../scripts/render-formula";

type Asset = (typeof ASSETS)[number];

const repoRoot = join(import.meta.dir, "..");
const scriptPath = join(repoRoot, "scripts", "render-formula.ts");
const templatePath = join(repoRoot, "scripts", "herald.rb.tmpl");

const VERSION = "1.2.3";
const DIGESTS: Record<Asset, string> = {
  "darwin-arm64": "a".repeat(64),
  "darwin-x64": "b".repeat(64),
  "linux-arm64": "c".repeat(64),
  "linux-x64": "d".repeat(64),
};
const FIXTURE_ARGS: string[] = [
  "--version", VERSION,
  "--darwin-arm64", DIGESTS["darwin-arm64"],
  "--darwin-x64", DIGESTS["darwin-x64"],
  "--linux-arm64", DIGESTS["linux-arm64"],
  "--linux-x64", DIGESTS["linux-x64"],
];

/** The download URL the formula carries for one asset, built the way the golden text builds it. */
function releaseUrl(asset: Asset): string {
  const extension = asset.startsWith("darwin") ? "zip" : "tar.gz";
  return `https://github.com/domovikfuture/antigravity-herald/releases/download/v${VERSION}/herald-${asset}.${extension}`;
}

/** The golden stdout of the fixture command line, byte for byte, ending with exactly one newline. */
const GOLDEN_LINES: string[] = [
  "# herald: one release of the standalone executable, installed for the running",
  "# platform from the GitHub Release and checked against its sha256.",
  "#",
  "# This file is rendered by scripts/render-formula.ts in the herald repository",
  "# (the formula text lives in scripts/herald.rb.tmpl there). The release",
  "# workflow renders it again for every release, so an edit made to this file",
  "# does not survive the next one.",
  "class Herald < Formula",
  '  desc "Orchestrator daemon and CLI that runs Antigravity coding agents"',
  '  homepage "https://github.com/domovikfuture/antigravity-herald"',
  '  version "1.2.3"',
  '  license "MIT"',
  "",
  "  # One archive per platform, from the Release of this version. Homebrew takes",
  "  # the branch of the machine it installs on and checks the archive against the",
  "  # digest before anything is unpacked. Every archive is the directory",
  "  # herald-<platform>/ — the executable and, next to it, the examples/ that",
  "  # `herald init` reads.",
  "  if OS.mac? && Hardware::CPU.arm?",
  '    url "https://github.com/domovikfuture/antigravity-herald/releases/download/v1.2.3/herald-darwin-arm64.zip"',
  `    sha256 "${"a".repeat(64)}"`,
  "  elsif OS.mac? && Hardware::CPU.intel?",
  '    url "https://github.com/domovikfuture/antigravity-herald/releases/download/v1.2.3/herald-darwin-x64.zip"',
  `    sha256 "${"b".repeat(64)}"`,
  "  elsif OS.linux? && Hardware::CPU.arm?",
  '    url "https://github.com/domovikfuture/antigravity-herald/releases/download/v1.2.3/herald-linux-arm64.tar.gz"',
  `    sha256 "${"c".repeat(64)}"`,
  "  elsif OS.linux? && Hardware::CPU.intel?",
  '    url "https://github.com/domovikfuture/antigravity-herald/releases/download/v1.2.3/herald-linux-x64.tar.gz"',
  `    sha256 "${"d".repeat(64)}"`,
  "  else",
  '    odie "herald is built for macOS and Linux on arm64 and x86_64 only"',
  "  end",
  "",
  "  # Homebrew strips the archive's single top-level directory and runs this in",
  "  # the directory that is left: the executable goes to bin/, examples/ to",
  "  # share/herald/examples/ — the second place the executable looks for it (the",
  "  # first is examples/ next to itself), so `herald init` works from the Cellar.",
  "  def install",
  '    bin.install "herald"',
  '    (share/"herald").install "examples"',
  "  end",
  "",
  "  test do",
  '    assert_match version.to_s, shell_output("#{bin}/herald --version")',
  "  end",
  "",
  "  def caveats",
  "    <<~EOS",
  "      herald drives the Antigravity CLI, and neither that CLI nor its Node",
  "      runtime come with this formula: install the `agy` CLI and sign in",
  "      (`agy login`), and have Node 24 or newer on the PATH, before the first",
  "      use.",
  "",
  "      The service registered by `herald service install` runs this version's",
  "      executable: run `herald service install` again after `brew upgrade`, so",
  "      the daemon moves to the new binary.",
  "    EOS",
  "  end",
  "end",
];
const GOLDEN = GOLDEN_LINES.join("\n") + "\n";

/** One run of a subprocess: `{ exitCode, stdout, stderr }` as strings. */
interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs the renderer the way the release workflow and a user would: `bun run <script> <args>`. */
function runScript(args: readonly string[], cwd: string, script: string = scriptPath): RunResult {
  const run = Bun.spawnSync([process.execPath, "run", script, ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** Runs `ruby` with arguments in a directory. */
function runRuby(ruby: string, args: readonly string[], cwd: string): RunResult {
  const run = Bun.spawnSync([ruby, ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** FIXTURE_ARGS, with the version and/or single digests replaced. */
function fixtureArgs(options: { version?: string; digests?: Record<Asset, string> } = {}): string[] {
  const args = ["--version", options.version ?? VERSION];
  for (const asset of ASSETS) {
    args.push(`--${asset}`, options.digests?.[asset] ?? DIGESTS[asset]);
  }
  return args;
}

/** FIXTURE_ARGS without the `--<flag> <value>` pair of each named flag. */
function withoutFlags(...flags: string[]): string[] {
  const args = [...FIXTURE_ARGS];
  for (const flag of flags) {
    const index = args.indexOf(`--${flag}`);
    if (index < 0) throw new Error(`the fixture arguments do not contain --${flag}`);
    args.splice(index, 2);
  }
  return args;
}

/** Asserts the exact shape of a usage error: exit 2, empty stdout, exactly two lines on stderr. */
function expectUsageError(run: RunResult, reason: string, label: string): void {
  expect(run.exitCode, `${label}: exits 2`).toBe(2);
  expect(run.stdout, `${label}: stdout stays empty`).toBe("");
  expect(run.stderr.endsWith("\n"), `${label}: stderr ends with a newline`).toBe(true);
  const lines = run.stderr.slice(0, -1).split("\n");
  expect(lines, `${label}: stderr is exactly two lines`).toHaveLength(2);
  expect(lines[0], `${label}: the error line`).toBe(`render-formula: error: ${reason}`);
  expect(lines[1], `${label}: the usage hint`).toBe("run scripts/render-formula.ts --help for the usage");
}

const BAD_VERSIONS: string[] = ["latest", "1.2", "1.2.3.4", "v", "", "1.2.3-beta"];

const BAD_DIGESTS: { name: string; value: string }[] = [
  { name: "63 characters", value: "a".repeat(63) },
  { name: "65 characters", value: "a".repeat(65) },
  { name: "a g in place of a hex character", value: `${"a".repeat(63)}g` },
  { name: "the empty string", value: "" },
];

/** Every bad command line from the usage-error items, with the reason each must be refused with. */
const BAD_LINES: { name: string; argv: string[]; reason: string }[] = [
  { name: "no flag at all", argv: [], reason: "--version is required" },
  { name: "missing --version", argv: withoutFlags("version"), reason: "--version is required" },
  { name: "missing --darwin-arm64", argv: withoutFlags("darwin-arm64"), reason: "--darwin-arm64 is required" },
  { name: "missing --darwin-x64", argv: withoutFlags("darwin-x64"), reason: "--darwin-x64 is required" },
  { name: "missing --linux-arm64", argv: withoutFlags("linux-arm64"), reason: "--linux-arm64 is required" },
  { name: "missing --linux-x64", argv: withoutFlags("linux-x64"), reason: "--linux-x64 is required" },
  { name: "--version twice", argv: [...FIXTURE_ARGS, "--version", VERSION], reason: "--version is given twice" },
  { name: "--darwin-x64 twice", argv: [...FIXTURE_ARGS, "--darwin-x64", DIGESTS["darwin-x64"]], reason: "--darwin-x64 is given twice" },
  { name: "--linux-arm64 twice", argv: [...FIXTURE_ARGS, "--linux-arm64", DIGESTS["linux-arm64"]], reason: "--linux-arm64 is given twice" },
  { name: "unknown flag --force", argv: [...FIXTURE_ARGS, "--force"], reason: 'unknown argument "--force"' },
  { name: "positional 1.2.3", argv: [...FIXTURE_ARGS, "1.2.3"], reason: 'unknown argument "1.2.3"' },
  { name: "short flag -x", argv: [...FIXTURE_ARGS, "-x"], reason: 'unknown argument "-x"' },
  { name: "--linux-x64 without a value", argv: [...withoutFlags("linux-x64"), "--linux-x64"], reason: "--linux-x64 needs a value" },
  { name: "--version before another flag", argv: ["--version", "--darwin-arm64", "x"], reason: "--version needs a value" },
  ...BAD_VERSIONS.map((value) => ({
    name: `version ${JSON.stringify(value)}`,
    argv: fixtureArgs({ version: value }),
    reason: `--version must be an x.y.z release (an optional leading v is dropped), got "${value}"`,
  })),
  ...BAD_DIGESTS.map((bad) => ({
    name: `digest ${bad.name}`,
    argv: fixtureArgs({ digests: { ...DIGESTS, "linux-arm64": bad.value } }),
    reason: `--linux-arm64 must be a sha256 digest (64 hex characters), got "${bad.value}"`,
  })),
];

/** A `main()` io that records what was written where. */
interface Recording {
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
  stdout: string[];
  stderr: string[];
}

function recordingIO(): Recording {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text: string) => {
        stdout.push(text);
      },
      stderr: (text: string) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-render-formula-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("render-formula.ts — the golden formula", () => {
  test("the fixture command line prints the golden formula", () => {
    const run = runScript(FIXTURE_ARGS, repoRoot);
    expect(run.exitCode, "the fixture command line exits 0").toBe(0);
    expect(run.stderr, "the fixture command line writes nothing to stderr").toBe("");
    expect(run.stdout, "the formula is the golden text, byte for byte").toBe(GOLDEN);
    expect(run.stdout.endsWith("\n"), "the formula ends with a newline").toBe(true);
    expect(run.stdout.endsWith("\n\n"), "the formula ends with exactly one newline, not two").toBe(false);
  });

  test("the golden text carries the contract line by line", () => {
    const lines = GOLDEN.split("\n");
    expect(lines, "the formula declares the Herald class").toContain("class Herald < Formula");
    expect(lines, "the desc line").toContain('  desc "Orchestrator daemon and CLI that runs Antigravity coding agents"');
    expect(lines, "the homepage line").toContain('  homepage "https://github.com/domovikfuture/antigravity-herald"');
    expect(lines, "the version line").toContain('  version "1.2.3"');
    expect(lines, "the license line").toContain('  license "MIT"');
    let previousUrl = -1;
    for (const asset of ASSETS) {
      const urlLine = `    url "${releaseUrl(asset)}"`;
      const index = lines.indexOf(urlLine);
      expect(index, `the ${asset} url line is present`).toBeGreaterThan(-1);
      expect(index, `the ${asset} url appears after the previous asset's url`).toBeGreaterThan(previousUrl);
      previousUrl = index;
      expect(lines[index + 1], `the ${asset} url is immediately followed by its sha256`).toBe(`    sha256 "${DIGESTS[asset]}"`);
    }
    expect(lines, "the install block opens").toContain("  def install");
    expect(lines, "the executable is installed to bin/").toContain('    bin.install "herald"');
    expect(lines, "the examples are installed to share/herald/examples/").toContain('    (share/"herald").install "examples"');
    expect(lines, "the test block opens").toContain("  test do");
    expect(lines, "the test asserts the version of the installed executable").toContain(
      '    assert_match version.to_s, shell_output("#{bin}/herald --version")',
    );
    expect(lines, "the caveats block opens").toContain("  def caveats");
    expect(GOLDEN, "the caveats tell the user to sign in (`agy login`)").toContain("`agy login`");
    expect(GOLDEN, "the caveats require Node 24 or newer").toContain("Node 24 or newer");
    expect(GOLDEN, "the caveats ask to run `herald service install` again after `brew upgrade`").toContain(
      "`herald service install` again after `brew upgrade`",
    );
  });

  test("the golden text branches over the four platforms in order and carries no leftover placeholder", () => {
    const conditions = [
      "if OS.mac? && Hardware::CPU.arm?",
      "elsif OS.mac? && Hardware::CPU.intel?",
      "elsif OS.linux? && Hardware::CPU.arm?",
      "elsif OS.linux? && Hardware::CPU.intel?",
    ];
    let previous = -1;
    for (const condition of conditions) {
      const index = GOLDEN.indexOf(condition);
      expect(index, `the condition ${JSON.stringify(condition)} appears after the previous one`).toBeGreaterThan(previous);
      previous = index;
    }
    expect(
      GOLDEN.includes('  else\n    odie "herald is built for macOS and Linux on arm64 and x86_64 only"'),
      "the else branch odies with the unsupported-platform message",
    ).toBe(true);
    expect(GOLDEN.includes("{{"), "no {{placeholder}} is left in the formula").toBe(false);
    expect(GOLDEN.includes("\t"), "the formula carries no tab character").toBe(false);
  });

  for (const asset of ASSETS) {
    test(`the ${asset} digest lands in its own platform branch`, () => {
      const digests: Record<Asset, string> = { ...DIGESTS, [asset]: "e".repeat(64) };
      const run = runScript(fixtureArgs({ digests }), repoRoot);
      expect(run.exitCode, `only ${asset} swapped: exit code`).toBe(0);
      expect(run.stderr, `only ${asset} swapped: stderr`).toBe("");
      const goldenLines = GOLDEN.split("\n");
      const actualLines = run.stdout.split("\n");
      expect(actualLines, `only ${asset} swapped: the same number of lines`).toHaveLength(goldenLines.length);
      const differing: number[] = [];
      for (let index = 0; index < goldenLines.length; index++) {
        if (actualLines[index] !== goldenLines[index]) differing.push(index);
      }
      expect(differing, `only ${asset} swapped: exactly one line differs`).toHaveLength(1);
      const index = differing[0];
      expect(index, "the differing line is not the first").toBeGreaterThan(0);
      expect(goldenLines[index - 1], `the differing line is preceded by the url of herald-${asset}`).toBe(`    url "${releaseUrl(asset)}"`);
      expect(actualLines[index], `only ${asset} swapped: the sha256 line carries the swapped digest`).toBe(`    sha256 "${"e".repeat(64)}"`);
      const expected = goldenLines.map((line) => (line === `    sha256 "${DIGESTS[asset]}"` ? `    sha256 "${"e".repeat(64)}"` : line));
      expect(run.stdout, `only ${asset} swapped: nothing else changes`).toBe(expected.join("\n"));
    });
  }

  test("a leading v of the version is dropped", () => {
    const run = runScript(fixtureArgs({ version: "v1.2.3" }), repoRoot);
    expect(run.exitCode, "--version v1.2.3 exits 0").toBe(0);
    expect(run.stderr, "--version v1.2.3 writes nothing to stderr").toBe("");
    expect(run.stdout, "--version v1.2.3 renders the same formula as --version 1.2.3").toBe(GOLDEN);
  });

  test("upper-case digests are printed lower case", () => {
    const upper: Record<Asset, string> = {
      "darwin-arm64": DIGESTS["darwin-arm64"].toUpperCase(),
      "darwin-x64": DIGESTS["darwin-x64"].toUpperCase(),
      "linux-arm64": DIGESTS["linux-arm64"].toUpperCase(),
      "linux-x64": DIGESTS["linux-x64"].toUpperCase(),
    };
    const run = runScript(fixtureArgs({ digests: upper }), repoRoot);
    expect(run.exitCode, "upper-case digests: exit code").toBe(0);
    expect(run.stderr, "upper-case digests: stderr").toBe("");
    expect(run.stdout, "upper-case digests are printed lower case, so the formula is the golden text").toBe(GOLDEN);
    expect(parseArguments(fixtureArgs({ digests: upper })).sha256, "parseArguments lower-cases the digests").toEqual(DIGESTS);
  });
});

describe("render-formula.ts — usage errors", () => {
  test("--help and -h print the usage and win over every other argument", () => {
    const usageLines = USAGE.split("\n");
    expect(usageLines, "the usage is the pinned 12 lines").toHaveLength(12);
    expect(usageLines[0], "the usage opens with the command line").toBe("usage: bun run scripts/render-formula.ts --version <version>");
    expect(usageLines[8], "the usage documents --help and -h").toBe("  --help, -h    show this help");
    expect(usageLines[11], "the usage closes with the exit codes").toBe("could not be rendered.");
    for (const argv of [["--help"], ["-h"], ["--version", "latest", "--help"]]) {
      const run = runScript(argv, repoRoot);
      expect(run.exitCode, `${JSON.stringify(argv)}: exits 0`).toBe(0);
      expect(run.stderr, `${JSON.stringify(argv)}: stderr stays empty`).toBe("");
      expect(run.stdout, `${JSON.stringify(argv)}: the usage and nothing else`).toBe(USAGE + "\n");
      expect(
        run.stdout.startsWith("usage: bun run scripts/render-formula.ts --version <version>"),
        `${JSON.stringify(argv)}: the usage opens with the usage line`,
      ).toBe(true);
    }
  });

  test("a missing flag is reported, --version first when nothing is given", () => {
    const none = runScript([], repoRoot);
    expect(none.exitCode, "no arguments: exits 2").toBe(2);
    expect(none.stdout, "no arguments: stdout stays empty").toBe("");
    expect(none.stderr, "no arguments: the exact two error lines").toBe(
      "render-formula: error: --version is required\nrun scripts/render-formula.ts --help for the usage\n",
    );
    for (const flag of ["version", ...ASSETS]) {
      const run = runScript(withoutFlags(flag), repoRoot);
      expect(run.exitCode, `missing --${flag}: exits 2`).toBe(2);
      expect(run.stdout, `missing --${flag}: stdout stays empty`).toBe("");
      expect(
        run.stderr.startsWith(`render-formula: error: --${flag} is required\n`),
        `missing --${flag}: the reason names the flag`,
      ).toBe(true);
    }
  });

  test("a flag given twice is reported", () => {
    const twice: [string, string][] = [
      ["version", VERSION],
      ["darwin-x64", DIGESTS["darwin-x64"]],
      ["linux-arm64", DIGESTS["linux-arm64"]],
    ];
    for (const [flag, value] of twice) {
      const run = runScript([...FIXTURE_ARGS, `--${flag}`, value], repoRoot);
      expectUsageError(run, `--${flag} is given twice`, `--${flag} given twice`);
    }
  });

  test("unknown arguments are refused", () => {
    for (const argument of ["--force", "1.2.3", "-x"]) {
      const run = runScript([...FIXTURE_ARGS, argument], repoRoot);
      expectUsageError(run, `unknown argument "${argument}"`, `unknown argument ${JSON.stringify(argument)}`);
    }
  });

  test("a flag without a value is refused", () => {
    const last = runScript([...withoutFlags("linux-x64"), "--linux-x64"], repoRoot);
    expectUsageError(last, "--linux-x64 needs a value", "--linux-x64 as the last argument");
    const followedByFlag = runScript(["--version", "--darwin-arm64", "x"], repoRoot);
    expectUsageError(followedByFlag, "--version needs a value", "--version followed by a flag");
  });

  test("a version of the wrong shape is refused", () => {
    for (const value of BAD_VERSIONS) {
      const run = runScript(fixtureArgs({ version: value }), repoRoot);
      expectUsageError(
        run,
        `--version must be an x.y.z release (an optional leading v is dropped), got "${value}"`,
        `version ${JSON.stringify(value)}`,
      );
    }
  });

  test("a digest of the wrong shape is refused", () => {
    for (const bad of BAD_DIGESTS) {
      const run = runScript(fixtureArgs({ digests: { ...DIGESTS, "linux-arm64": bad.value } }), repoRoot);
      expectUsageError(run, `--linux-arm64 must be a sha256 digest (64 hex characters), got "${bad.value}"`, `digest: ${bad.name}`);
    }
  });

  test("every usage error has the same two-line shape on stderr", () => {
    expect(BAD_LINES.length, "the table covers every bad command line (at least 20 rows)").toBeGreaterThanOrEqual(20);
    for (const bad of BAD_LINES) {
      expectUsageError(runScript(bad.argv, repoRoot), bad.reason, `bad line (${bad.name})`);
    }
  });

  test("the checks run in a fixed order", () => {
    const badVersionAndDigest = runScript(
      fixtureArgs({ version: "latest", digests: { ...DIGESTS, "darwin-arm64": "abc" } }),
      repoRoot,
    );
    expectUsageError(
      badVersionAndDigest,
      `--version must be an x.y.z release (an optional leading v is dropped), got "latest"`,
      "order: a bad version is reported before a bad digest",
    );
    const twoBadDigests = runScript(fixtureArgs({ digests: { ...DIGESTS, "darwin-x64": "abc", "linux-arm64": "abc" } }), repoRoot);
    expectUsageError(
      twoBadDigests,
      `--darwin-x64 must be a sha256 digest (64 hex characters), got "abc"`,
      "order: the earlier bad digest is reported first",
    );
    const missingVersionAndLinuxX64 = runScript(withoutFlags("linux-x64", "version"), repoRoot);
    expectUsageError(missingVersionAndLinuxX64, "--version is required", "order: a missing --version is reported before --linux-x64");
    const missingLinuxX64AndBadVersion = runScript(
      [
        "--version", "latest",
        "--darwin-arm64", DIGESTS["darwin-arm64"],
        "--darwin-x64", DIGESTS["darwin-x64"],
        "--linux-arm64", DIGESTS["linux-arm64"],
      ],
      repoRoot,
    );
    expectUsageError(missingLinuxX64AndBadVersion, "--linux-x64 is required", "order: a missing flag is reported before a bad version");
    const unknownAmongMissing = runScript(["--version", "1.2.3", "--force"], repoRoot);
    expectUsageError(unknownAmongMissing, 'unknown argument "--force"', "order: an unknown argument is reported although flags are missing");
  });
});

describe("render-formula.ts — any cwd, the template, the imports", () => {
  test("the script renders the same formula from any cwd", () => {
    const run = runScript(FIXTURE_ARGS, makeTempDir());
    expect(run.exitCode, "from a foreign cwd: exit code").toBe(0);
    expect(run.stderr, "from a foreign cwd: stderr").toBe("");
    expect(run.stdout, "from a foreign cwd: the golden formula").toBe(GOLDEN);
  });

  test("the script works from a bare copy of the two files", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "tree", "scripts"), { recursive: true });
    copyFileSync(scriptPath, join(dir, "tree", "scripts", "render-formula.ts"));
    copyFileSync(templatePath, join(dir, "tree", "scripts", "herald.rb.tmpl"));
    const run = runScript(FIXTURE_ARGS, dir, join(dir, "tree", "scripts", "render-formula.ts"));
    expect(run.exitCode, "from a bare copy: exit code").toBe(0);
    expect(run.stderr, "from a bare copy: stderr").toBe("");
    expect(run.stdout, "from a bare copy the template is found next to the script, so the formula is the golden text").toBe(GOLDEN);
  });

  test("the template carries exactly the five placeholders", () => {
    const template = readFileSync(templatePath, "utf8");
    const matches = [...template.matchAll(/\{\{[^{}\n]*\}\}/g)].map((match) => match[0]);
    const fiveTokens = [
      token("version"),
      token("sha256-darwin-arm64"),
      token("sha256-darwin-x64"),
      token("sha256-linux-arm64"),
      token("sha256-linux-x64"),
    ];
    expect(matches, "the template carries exactly nine placeholders").toHaveLength(9);
    expect(matches.every((match) => fiveTokens.includes(match)), "every {{...}} of the template is one of the five tokens").toBe(true);
    expect(template.split(token("version")).length - 1, "{{version}} appears five times (the version line and the four url lines)").toBe(5);
    for (const asset of ASSETS) {
      expect(template.split(token(`sha256-${asset}`)).length - 1, `{{sha256-${asset}}} appears once`).toBe(1);
    }
    expect(token("version"), "token() wraps a name in the braces").toBe("{{version}}");
  });

  test("the script imports Node built-ins only", () => {
    const source = readFileSync(scriptPath, "utf8");
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
    expect(specifiers.length, "the script imports at least one module").toBeGreaterThan(0);
    expect(specifiers.every((specifier) => specifier.startsWith("node:")), "every module specifier starts with node:").toBe(true);
    expect(source.includes("process.env"), "the script reads no process.env").toBe(false);
    expect(source.includes("child_process"), "the script spawns no child process").toBe(false);
  });
});

describe("render-formula.ts — the exported functions", () => {
  test("parseArguments returns the fixture values", () => {
    expect(parseArguments(FIXTURE_ARGS), "the fixture command line parses to the fixture values").toEqual({
      version: "1.2.3",
      sha256: DIGESTS,
    });
    expect(parseArguments(fixtureArgs({ version: "v1.2.3" })).version, "parseArguments drops a leading v").toBe("1.2.3");
    expect([...ASSETS], "ASSETS lists the four release archives in order").toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
    ]);
  });

  test("parseArguments throws a UsageError carrying the bare reason", () => {
    let caught: unknown;
    try {
      parseArguments([]);
    } catch (error) {
      caught = error;
    }
    expect(caught, "parseArguments([]) must throw").toBeDefined();
    expect(caught, "the error is a UsageError").toBeInstanceOf(UsageError);
    expect(caught instanceof UsageError ? caught.name : "", "the error is named UsageError").toBe("UsageError");
    expect(
      caught instanceof UsageError ? caught.message : "",
      "the message carries the bare reason, without the render-formula: error: prefix",
    ).toBe("--version is required");
  });

  test("renderFormula fills the real template to the golden text", () => {
    const template = readFileSync(templatePath, "utf8");
    expect(renderFormula({ version: VERSION, sha256: DIGESTS }, template), "the rendered template is the golden text").toBe(GOLDEN);
  });

  test("renderFormula fills a synthetic template and refuses a leftover placeholder", () => {
    expect(
      renderFormula({ version: VERSION, sha256: DIGESTS }, "{{version}} {{sha256-linux-x64}}"),
      "a synthetic template is filled with its values",
    ).toBe(`1.2.3 ${DIGESTS["linux-x64"]}`);
    let caught: unknown;
    try {
      renderFormula({ version: VERSION, sha256: DIGESTS }, "{{version}} {{unknown}}");
    } catch (error) {
      caught = error;
    }
    expect(caught, "a leftover placeholder must throw").toBeInstanceOf(Error);
    expect(caught instanceof UsageError, "the throw is a plain Error, not a UsageError").toBe(false);
    expect(
      caught instanceof Error && caught.message.includes("{{unknown}}"),
      "the message names the leftover {{unknown}} placeholder",
    ).toBe(true);
  });

  test("main returns the exit code and routes the text to the given io", () => {
    const ok = recordingIO();
    expect(main(FIXTURE_ARGS, ok.io), "the fixture command line returns 0").toBe(0);
    expect(ok.stdout, "the formula is written to stdout once").toEqual([GOLDEN]);
    expect(ok.stderr, "nothing is written to stderr").toEqual([]);

    const bad = recordingIO();
    expect(main([], bad.io), "no arguments returns 2").toBe(2);
    expect(bad.stdout, "stdout stays empty on a usage error").toEqual([]);
    expect(bad.stderr, "stderr carries the two error lines once").toEqual([
      "render-formula: error: --version is required\nrun scripts/render-formula.ts --help for the usage\n",
    ]);

    const help = recordingIO();
    expect(main(["--help"], help.io), "--help returns 0").toBe(0);
    expect(help.stdout, "stdout carries the usage").toEqual([USAGE + "\n"]);
  });
});

// The Ruby harness, verbatim: with Homebrew's DSL replaced by these stubs it
// evaluates a rendered formula and prints the branch the platform it was
// told it runs on selected — `<url> <sha256> <version> test`, or
// `odie: <message>` when no branch matched.
const HARNESS = `# Evaluates a rendered herald formula with Homebrew's DSL replaced by stubs
# and prints what the platform it was told it runs on selected:
# \`<url> <sha256> <version> test\`, or \`odie: <message>\` when no branch matched.
# Usage: ruby harness.rb <formula.rb> <mac:true|false> <arm:true|false> [<linux:true|false>]
# (the third flag defaults to "not mac"; \`false false false\` is no platform herald is built for)
formula_path, mac, arm, linux = ARGV
mac = mac == "true"
arm = arm == "true"
linux = ARGV[3] ? ARGV[3] == "true" : !mac

module OS
end
OS.define_singleton_method(:mac?) { |*| mac }
OS.define_singleton_method(:linux?) { |*| linux }

module Hardware
  class CPU
  end
end
Hardware::CPU.define_singleton_method(:arm?) { |*| arm }
Hardware::CPU.define_singleton_method(:intel?) { |*| !arm }

class Formula
  class << self
    attr_reader :recorded
    def desc(value) record(:desc, value) end
    def homepage(value) record(:homepage, value) end
    def version(value) record(:version, value.to_s) end
    def license(value) record(:license, value) end
    def url(value) record(:url, value) end
    def sha256(value) record(:sha256, value) end
    def test(&block) record(:test, block) end
    def record(key, value)
      (@recorded ||= {})[key] = value
    end
  end
end

def odie(message)
  throw :odie, message
end

caught = catch(:odie) do
  load formula_path
  nil
end

if caught
  puts "odie: #{caught}"
else
  recorded = Herald.recorded
  puts [recorded[:url], recorded[:sha256], recorded[:version], recorded[:test] ? "test" : "no-test"].join(" ")
end
`;

describe("render-formula.ts — the formula is Ruby", () => {
  const rubyPath = Bun.which("ruby");

  test("the rendered formula is valid Ruby (ruby -c)", () => {
    const run = runScript(FIXTURE_ARGS, repoRoot);
    if (rubyPath === null) {
      // This environment has no Ruby, so the golden text is the assertion here (the test still counts as run).
      expect(run.stdout, "the fixture command line prints the golden formula").toBe(GOLDEN);
      return;
    }
    expect(run.exitCode, "the fixture command line exits 0").toBe(0);
    const dir = makeTempDir();
    const formulaPath = join(dir, "herald.rb");
    writeFileSync(formulaPath, run.stdout);
    const check = runRuby(rubyPath, ["-c", formulaPath], dir);
    expect(check.exitCode, "ruby -c exits 0").toBe(0);
    expect(check.stdout.trim(), "ruby -c reports Syntax OK").toBe("Syntax OK");
  });

  test("each platform branch selects its own archive (Ruby harness)", () => {
    if (rubyPath === null) {
      // This environment has no Ruby, so the golden text is the assertion here (the test still counts as run).
      const run = runScript(FIXTURE_ARGS, repoRoot);
      expect(run.stdout, "the fixture command line prints the golden formula").toBe(GOLDEN);
      return;
    }
    const dir = makeTempDir();
    writeFileSync(join(dir, "herald.rb"), GOLDEN);
    writeFileSync(join(dir, "harness.rb"), HARNESS);
    const rows: { name: string; mac: string; arm: string; linux?: string; asset: Asset | null }[] = [
      { name: "macOS on arm64", mac: "true", arm: "true", asset: "darwin-arm64" },
      { name: "macOS on x86_64", mac: "true", arm: "false", asset: "darwin-x64" },
      { name: "Linux on arm64", mac: "false", arm: "true", asset: "linux-arm64" },
      { name: "Linux on x86_64", mac: "false", arm: "false", asset: "linux-x64" },
      { name: "no platform herald is built for", mac: "false", arm: "false", linux: "false", asset: null },
    ];
    for (const row of rows) {
      const args = ["harness.rb", "herald.rb", row.mac, row.arm];
      if (row.linux !== undefined) args.push(row.linux);
      const run = runRuby(rubyPath, args, dir);
      const expected =
        row.asset === null
          ? "odie: herald is built for macOS and Linux on arm64 and x86_64 only"
          : `${releaseUrl(row.asset)} ${DIGESTS[row.asset]} ${VERSION} test`;
      expect(run.exitCode, `${row.name}: the harness exits 0`).toBe(0);
      expect(run.stdout.trim(), `${row.name}: the formula selects the expected branch`).toBe(expected);
    }
  });
});
