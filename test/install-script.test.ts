import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";

const scriptPath = join(import.meta.dir, "..", "scripts", "install.sh");

function runInstall(args: string[]) {
  const proc = Bun.spawnSync(["sh", scriptPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("scripts/install.sh", () => {
  test("is executable and passes POSIX sh syntax check", () => {
    expect(statSync(scriptPath).mode & 0o111).not.toBe(0);
    const check = Bun.spawnSync(["sh", "-n", scriptPath], { stdout: "pipe", stderr: "pipe" });
    expect(check.exitCode).toBe(0);
  });

  test("--help prints usage and exits 0", () => {
    const res = runInstall(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("usage: scripts/install.sh");
    expect(res.stdout).toContain("--dry-run");
  });

  test("--dry-run normalizes version and resolves expected GitHub Release URLs without network", () => {
    const res = runInstall([
      "--dry-run",
      "--version",
      "0.9.11",
      "--install-dir",
      "/tmp/h-inst",
      "--bin-dir",
      "/tmp/h-bin",
    ]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("tag=v0.9.11\n");
    expect(res.stdout).toMatch(
      /url=https:\/\/github\.com\/domovikfuture\/antigravity-herald\/releases\/download\/v0\.9\.11\/herald-(darwin|linux)-(arm64|x64)\.(zip|tar\.gz)/,
    );
    expect(res.stdout).toContain(
      "checksums_url=https://github.com/domovikfuture/antigravity-herald/releases/download/v0.9.11/SHA256SUMS",
    );
    expect(res.stdout).toContain("install_dir=/tmp/h-inst\n");
    expect(res.stdout).toContain("bin_dir=/tmp/h-bin\n");
  });

  test("rejects unknown options with non-zero exit", () => {
    const res = runInstall(["--unknown-flag"]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("unknown argument");
  });
});
