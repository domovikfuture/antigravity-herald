// scripts/build-binary.sh (distribution spec section 4.1): the build contract
// is pinned statically (bash 3.2, the bun build line, the ad-hoc re-sign that
// macOS 27 requires, the files that travel with the binary), the cheap paths
// run for real (usage, argument validation), and ONE native build per run
// proves the whole script end to end: the output directory is complete and
// the binary it holds answers --version and prints itself as its own daemon
// command. Cross targets are never built here (Bun fetches the target runtime
// over the network for them).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION } from "../src/version";

const repoRoot = join(import.meta.dir, "..");
const script = join(repoRoot, "scripts", "build-binary.sh");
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

function run(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bash", script, ...args], {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/** Lines that are not comments and not the usage heredoc (the code the shell runs). */
function codeLines(text: string): string[] {
  const lines: string[] = [];
  let inUsage = false;
  for (const line of text.split("\n")) {
    if (line === "<<'USAGE'") inUsage = true;
    if (line === "USAGE") {
      inUsage = false;
      continue;
    }
    if (inUsage || /^\s*#/.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

describe("scripts/build-binary.sh — shell compatibility", () => {
  test("parses under /bin/bash (3.2 on macOS) and uses no bash-4-only syntax", () => {
    const check = Bun.spawnSync(["bash", "-n", script], { stdout: "pipe", stderr: "pipe" });
    expect(check.exitCode).toBe(0);
    expect(check.stderr.toString()).toBe("");
    const code = codeLines(source).join("\n");
    for (const bash4Only of [/\bdeclare\s+-A\b/, /\bmapfile\b/, /\breadarray\b/, /\$\{[A-Za-z_]+(,,|\^\^)\}/, /\|&/, /;;&/, /&>>/]) {
      expect(bash4Only.test(code)).toBe(false);
    }
  });

  test("runs with set -euo pipefail and locates the repository from its own path", () => {
    expect(source).toContain("set -euo pipefail");
    expect(source).toContain('ROOT="$(cd "$(dirname "$0")/.." && pwd)"');
  });
});

describe("scripts/build-binary.sh — usage and argument validation", () => {
  test("--help exits 0 and documents --target, --out and the native default", () => {
    const result = run(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("usage: scripts/build-binary.sh [--target <t>] [--out <dir>]");
    expect(result.stdout).toContain("bun-darwin-arm64 | bun-darwin-x64 | bun-linux-x64 | bun-linux-arm64");
    expect(result.stdout).toContain("build/<target>, or build/native");
  });

  test("an unknown --target is refused before anything is built", () => {
    const out = join(makeTempDir("herald-build-refused-"), "out");
    const result = run(["--target", "bun-windows-x64", "--out", out]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('unknown target "bun-windows-x64"');
    expect(result.stderr).toContain("bun-darwin-arm64, bun-darwin-x64, bun-linux-x64 or bun-linux-arm64");
    expect(existsSync(out)).toBe(false);
    expect(result.stdout).not.toContain("bun build");
  });

  test("an unknown argument prints the usage on stderr and exits 1", () => {
    const result = run(["--release"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('unknown argument "--release"');
    expect(result.stderr).toContain("usage: scripts/build-binary.sh");
  });
});

describe("scripts/build-binary.sh — the build contract", () => {
  test("compiles src/cli.ts with bun build --compile --minify into <out>/herald; the native build passes no --target", () => {
    const code = codeLines(source).join("\n");
    expect(code).toContain("BUILD_ARGS=(build --compile --minify)");
    expect(code).toContain('[ -z "$TARGET" ] || BUILD_ARGS+=(--target "$TARGET")');
    expect(code).toContain('BUILD_ARGS+=(--outfile "$OUT_ABS/herald" src/cli.ts)');
    expect(code).toContain('bun "${BUILD_ARGS[@]}"');
    expect(code).toContain('OUT="build/${TARGET:-native}"');
  });

  test("a Mach-O output is signed again ad hoc and verified strictly (macOS 27 kills Bun's own signature)", () => {
    const code = codeLines(source).join("\n");
    expect(code).toContain('if file "$OUT_ABS/herald" | grep -q "Mach-O"; then');
    expect(code).toContain('codesign --force --sign - "$OUT_ABS/herald"');
    expect(code).toContain('codesign --verify --strict "$OUT_ABS/herald"');
    expect(code).toContain("a macOS build must be signed again with /usr/bin/codesign; build it on macOS");
  });

  test("examples/ and the three docs travel with the binary; the file list and the sizes are printed", () => {
    const code = codeLines(source).join("\n");
    expect(code).toContain('cp -R examples "$OUT_ABS/examples"');
    expect(code).toContain('cp README.md LICENSE CHANGELOG.md "$OUT_ABS/"');
    expect(code).toContain("find . -type f | sort");
    expect(code).toContain('wc -c < "$OUT_ABS/herald"');
    expect(code).toContain('du -sh "$OUT_ABS"');
  });

  test("only the native build is smoke-tested (--version must print the package.json version)", () => {
    const code = codeLines(source).join("\n");
    expect(code).toContain('if [ -z "$TARGET" ]; then');
    expect(code).toContain('OUTPUT="$("$OUT_ABS/herald" --version)"');
    // The case pattern, built without a backslash in this file: *"version":"$VERSION"*
    const backslash = String.fromCharCode(92)
    const quoted = (value: string): string => `${backslash}"${value}${backslash}"`;
    expect(code).toContain(`*"${quoted("version")}:${quoted("$VERSION")}"*)`);
  });

  test("package.json wires build:binary to the executable script; build/ is ignored", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:binary"]).toBe("scripts/build-binary.sh");
    expect(statSync(script).mode & 0o111).not.toBe(0);
    const ignored = readFileSync(join(repoRoot, ".gitignore"), "utf8").split("\n");
    expect(ignored).toContain("build/");
  });
});

describe("scripts/build-binary.sh — one real native build", () => {
  test("from any cwd: the directory is complete, the binary answers --version and is its own daemon command", () => {
    const tmp = makeTempDir("herald-build-native-");
    const out = join(tmp, "out");
    // Run from the temp dir: the script finds the repository by its own path.
    const result = run(["--out", out], { cwd: tmp });
    // codesign reports the replaced signature on stderr; nothing else may.
    expect(result.stderr.replace(/^.*: replacing existing signature\n?/gm, "")).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`"version":"${CLI_VERSION}"`);

    // The archive layout: the binary, examples/ and the three docs, nothing else.
    const top = readdirSync(out).sort();
    expect(top).toEqual(["CHANGELOG.md", "LICENSE", "README.md", "examples", "herald"]);
    for (const relative of [
      "examples/personal-direct.config.json",
      "examples/work-pr-gated.config.json",
      "examples/workflows/pr-gated.md",
      "examples/skills/retry-after-timeout/SKILL.md",
    ]) {
      expect(existsSync(join(out, relative))).toBe(true);
    }
    expect(readdirSync(join(out, "examples")).sort()).toEqual(
      readdirSync(join(repoRoot, "examples")).sort(),
    );

    // The file list (right-aligned byte counts) and the size line.
    expect(result.stdout).toMatch(/^\s+\d+\s+examples\/personal-direct\.config\.json$/m);
    expect(result.stdout).toMatch(/^\s+\d+\s+herald$/m);
    expect(result.stdout).toMatch(/herald: \d+ bytes; directory: /);

    // process.execPath is the real path (/var is a symlink to /private/var).
    const binary = realpathSync(join(out, "herald"));
    const version = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString()).toBe(`{"name":"antigravity-herald","version":"${CLI_VERSION}"}\n`);

    // `service print --init launchd` renders the plist without a home: the
    // executable is its own daemon program (src/paths.ts detectStandalone on a
    // real binary); `--init` names the launchd agent on Linux too, where the
    // default is the systemd unit.
    const home = join(tmp, "home");
    const print = Bun.spawnSync([binary, "service", "print", "--init", "launchd", "--home", home, "--profile", "build-test"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmp },
    });
    expect(print.exitCode).toBe(0);
    const plist = print.stdout.toString();
    expect(plist).toContain("  <string>com.herald.build-test</string>");
    expect(plist).toContain(
      ["  <array>", `    <string>${binary}</string>`, `    <string>daemon</string>`, `    <string>--home</string>`, `    <string>${home}</string>`, "  </array>"].join("\n"),
    );
    expect(plist).not.toContain("<string>run</string>");
    expect(existsSync(home)).toBe(false);
  }, 60_000);
});
