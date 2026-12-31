import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema, mergeGuardrails } from "../src/config";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  escapeSbplString,
  wrapCommandWithOsSandbox,
} from "../src/acp/sandbox";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("OS-level worker sandbox", () => {
  test("escapeSbplString escapes backslashes and double quotes", () => {
    expect(escapeSbplString('/path/with "quotes" and \\slash')).toBe('/path/with \\"quotes\\" and \\\\slash');
  });

  test("mergeGuardrails merges sandbox monotonically (project may tighten off -> os, never weaken os -> off)", () => {
    const baseOff = appConfigSchema.parse({ guardrails: { sandbox: "off" } }).guardrails;
    const baseOs = appConfigSchema.parse({ guardrails: { sandbox: "os" } }).guardrails;

    expect(mergeGuardrails(baseOff, { sandbox: "os" }).sandbox).toBe("os");
    expect(mergeGuardrails(baseOs, { sandbox: "off" }).sandbox).toBe("os");
    expect(mergeGuardrails(baseOff, undefined).sandbox).toBe("off");
    expect(mergeGuardrails(baseOs, undefined).sandbox).toBe("os");
  });

  test("buildSeatbeltProfile denies sensitive reads and restricts writes", () => {
    const profile = buildSeatbeltProfile({
      writePaths: ["/tmp/worktree-a"],
      denyReadPaths: ["/Users/your-user/.ssh"],
      denyReadFiles: ["/Users/your-user/.herald/.env"],
      allowTempDirs: true,
    });
    expect(profile).toContain("(version 1)");
    expect(profile).toContain('(deny file-read* (subpath "/Users/your-user/.ssh"))');
    expect(profile).toContain('(deny file-read* (literal "/Users/your-user/.herald/.env"))');
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(allow file-write* (subpath "/tmp/worktree-a"))');
    expect(profile).toContain('(allow file-write* (subpath "/tmp"))');
  });

  test("buildSeatbeltProfile allows macOS PTY slave devices (/dev/ttysNNN) without broadening /dev/*", () => {
    const profile = buildSeatbeltProfile({
      writePaths: ["/tmp/worktree-a"],
      denyReadPaths: [],
      allowTempDirs: false,
    });

    expect(profile).toContain('(allow file-write* (literal "/dev/ptmx"))');
    expect(profile).toContain('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');

    // Must not allow writes to all of /dev or arbitrary /dev/* devices.
    expect(profile).not.toContain('(subpath "/dev")');
    expect(profile).not.toContain('(subpath "/dev/")');
    expect(profile).not.toMatch(/\(allow file-write\* \(regex #"\^\/dev\/\.\*/);

    // Extract the /dev/ttys regex from the profile and verify its match boundary.
    const match = profile.match(/\(allow file-write\* \(regex #"([^"]+)"\)\)/);
    expect(match).not.toBeNull();
    const ptySlaveRe = new RegExp(match![1]!);
    expect(ptySlaveRe.test("/dev/ttys0")).toBe(true);
    expect(ptySlaveRe.test("/dev/ttys004")).toBe(true);
    expect(ptySlaveRe.test("/dev/ttys1024")).toBe(true);
    expect(ptySlaveRe.test("/dev/ttys")).toBe(false);
    expect(ptySlaveRe.test("/dev/ttys004/extra")).toBe(false);
    expect(ptySlaveRe.test("/dev/disk0")).toBe(false);
    expect(ptySlaveRe.test("/dev/rdisk0")).toBe(false);
    expect(ptySlaveRe.test("/dev/bpf0")).toBe(false);
  });

  test("buildBwrapArgs mounts root read-only, binds workspace writable, and masks sensitive dirs", () => {
    const home = makeTemp("herald-bwrap-home-");
    const ws = makeTemp("herald-bwrap-ws-");
    const ssh = join(home, ".ssh");
    mkdirSync(ssh, { recursive: true });

    const args = buildBwrapArgs(["agy", "acp", "--stdio"], {
      writePaths: [ws],
      denyReadPaths: [ssh],
      userHome: home,
    });
    expect(args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
    expect(args).toContain("--bind");
    expect(args).toContain(ws);
    expect(args).toContain("--tmpfs");
    expect(args).toContain(ssh);
    expect(args.slice(-4)).toEqual(["--", "agy", "acp", "--stdio"]);
  });

  test("wrapCommandWithOsSandbox handles off, darwin, linux, missing binary, and unsupported platform", () => {
    const ws = makeTemp("herald-sb-ws-");
    const fakeBin = join(ws, "fake-bwrap");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const passthrough = wrapCommandWithOsSandbox(["echo", "hi"], { mode: "off", workspaceRoot: ws });
    expect(passthrough).toEqual({ command: ["echo", "hi"], applied: false, backend: "none" });

    const darwin = wrapCommandWithOsSandbox(["echo", "hi"], {
      mode: "os",
      workspaceRoot: ws,
      platform: "darwin",
      sandboxExecPath: fakeBin,
    });
    expect(darwin.applied).toBe(true);
    expect(darwin.backend).toBe("sandbox-exec");
    expect(darwin.command[0]).toBe(fakeBin);
    expect(darwin.command[1]).toBe("-p");
    expect(darwin.command.slice(-2)).toEqual(["echo", "hi"]);

    const linux = wrapCommandWithOsSandbox(["echo", "hi"], {
      mode: "os",
      workspaceRoot: ws,
      platform: "linux",
      bwrapPath: fakeBin,
    });
    expect(linux.applied).toBe(true);
    expect(linux.backend).toBe("bwrap");
    expect(linux.command[0]).toBe(fakeBin);

    const missing = wrapCommandWithOsSandbox(["echo", "hi"], {
      mode: "os",
      workspaceRoot: ws,
      platform: "linux",
      bwrapPath: join(ws, "does-not-exist"),
    });
    expect(missing.applied).toBe(false);
    expect(missing.backend).toBe("none");
    expect(missing.warning).toContain("bubblewrap");

    const unsupported = wrapCommandWithOsSandbox(["echo", "hi"], {
      mode: "os",
      workspaceRoot: ws,
      platform: "win32",
    });
    expect(unsupported.applied).toBe(false);
    expect(unsupported.warning).toContain("win32");
  });

  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    test("live macOS Seatbelt kernel allows workspace writes and blocks outside writes & sensitive reads", () => {
      const wsDir = makeTemp("herald-seatbelt-ws-");
      const outsideDir = makeTemp("herald-seatbelt-out-");
      const secretDir = makeTemp("herald-seatbelt-secret-");
      const secretFile = join(secretDir, "id_test");
      writeFileSync(secretFile, "TOP_SECRET_MARKER_VALUE\n");

      const wrap = (script: string) =>
        wrapCommandWithOsSandbox(["/bin/sh", "-c", script], {
          mode: "os",
          workspaceRoot: wsDir,
          denyReadPaths: [secretDir],
          platform: "darwin",
          allowTempDirs: false,
          includeDefaultRuntimeDirs: false,
        });

      const okCmd = wrap(`printf "ok" > "${join(wsDir, "ok.txt")}"`);
      expect(okCmd.applied).toBe(true);
      const okRes = Bun.spawnSync(okCmd.command, { stdout: "pipe", stderr: "pipe" });
      expect(okRes.exitCode).toBe(0);
      expect(readFileSync(join(wsDir, "ok.txt"), "utf8")).toBe("ok");

      const blockedWrite = wrap(`printf "nope" > "${join(outsideDir, "escape.txt")}"`);
      const writeRes = Bun.spawnSync(blockedWrite.command, { stdout: "pipe", stderr: "pipe" });
      expect(writeRes.exitCode).not.toBe(0);
      expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);

      const blockedRead = wrap(`cat "${secretFile}"`);
      const readRes = Bun.spawnSync(blockedRead.command, { stdout: "pipe", stderr: "pipe" });
      expect(readRes.exitCode).not.toBe(0);
      expect(readRes.stdout.toString()).not.toContain("TOP_SECRET_MARKER_VALUE");
    });

    test("live macOS Seatbelt kernel allows allocating and writing to a PTY slave device", () => {
      const wsDir = makeTemp("herald-seatbelt-pty-");
      const ptyCmd = wrapCommandWithOsSandbox(["/usr/bin/script", "-q", "/dev/null", "/bin/echo", "pty-ok"], {
        mode: "os",
        workspaceRoot: wsDir,
        platform: "darwin",
        allowTempDirs: false,
        includeDefaultRuntimeDirs: false,
      });
      expect(ptyCmd.applied).toBe(true);
      const ptyRes = Bun.spawnSync(ptyCmd.command, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(ptyRes.exitCode).toBe(0);
      expect(ptyRes.stdout.toString()).toContain("pty-ok");
    });
  }
});
