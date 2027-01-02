import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  detectInstallMethod,
  parseSha256Sums,
  resolveReleaseAsset,
  runUpgrade,
} from "../src/upgrade";
import { runCli, type CliIO } from "../src/cli";
import { launchAgentPath } from "../src/service/launchd";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeRegistryFetch(latest: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("registry.npmjs.org")) {
      return new Response(JSON.stringify({ version: latest }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("herald upgrade (v0.17.0)", () => {
  test("detectInstallMethod distinguishes homebrew, standalone, and source installs", () => {
    expect(
      detectInstallMethod("/opt/homebrew/bin/herald", {
        realpath: () => "/opt/homebrew/Cellar/herald/0.16.0/bin/herald",
        isStandalone: true,
      }),
    ).toBe("homebrew");
    expect(
      detectInstallMethod("/opt/herald-standalone/herald", {
        realpath: (p) => p,
        isStandalone: true,
      }),
    ).toBe("standalone");
    expect(
      detectInstallMethod("/opt/homebrew/bin/bun", {
        realpath: () => "/opt/homebrew/Cellar/bun/1.4.0/bin/bun",
        isStandalone: false,
      }),
    ).toBe("source");
    expect(
      detectInstallMethod("/usr/bin/bun", {
        realpath: (p) => p,
        isStandalone: false,
      }),
    ).toBe("source");
  });

  test("resolveReleaseAsset matches release.yml zip/tar.gz layout", () => {
    expect(resolveReleaseAsset("darwin", "arm64")).toEqual({
      assetDir: "herald-darwin-arm64",
      archiveName: "herald-darwin-arm64.zip",
      archiveKind: "zip",
    });
    expect(resolveReleaseAsset("linux", "x64")).toEqual({
      assetDir: "herald-linux-x64",
      archiveName: "herald-linux-x64.tar.gz",
      archiveKind: "tar.gz",
    });
    expect(resolveReleaseAsset("win32", "x64")).toBeNull();
  });

  test("parseSha256Sums extracts exact matching entry", () => {
    const h1 = "a".repeat(64);
    const h2 = "b".repeat(64);
    const text = `${h1}  herald-darwin-arm64.zip\n${h2} *dist/herald-linux-x64.tar.gz\n`;
    expect(parseSha256Sums(text, "herald-darwin-arm64.zip")).toBe(h1);
    expect(parseSha256Sums(text, "herald-linux-x64.tar.gz")).toBe(h2);
    expect(parseSha256Sums(text, "missing.zip")).toBeNull();
  });

  test("up-to-date short-circuits and offline registry errors cleanly", async () => {
    const up = await runUpgrade({
      currentVersion: "0.17.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.17.0/bin/herald",
      fetch: makeRegistryFetch("0.17.0"),
    });
    expect(up.ok).toBe(true);
    expect(up.status).toBe("up-to-date");

    const offline = await runUpgrade({
      currentVersion: "0.16.0",
      execPath: "/usr/bin/bun",
      isStandalone: false,
      fetch: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(offline.ok).toBe(false);
    expect(offline.status).toBe("error");
  });

  test("homebrew dry-run, upgrade with restart, --no-restart, and permission hint", async () => {
    const calls: string[][] = [];
    const dry = await runUpgrade({
      currentVersion: "0.16.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.16.0/bin/herald",
      dryRun: true,
      fetch: makeRegistryFetch("0.17.0"),
      runCommand: (cmd) => {
        calls.push(cmd);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(dry.ok).toBe(true);
    expect(dry.status).toBe("dry-run");
    expect(calls.length).toBe(0);

    const upgraded = await runUpgrade({
      currentVersion: "0.16.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.16.0/bin/herald",
      fetch: makeRegistryFetch("0.17.0"),
      runCommand: (cmd) => {
        calls.push(cmd);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.status).toBe("upgraded");
    expect(upgraded.restarted).toBe(true);
    expect(calls).toEqual([
      ["brew", "update"],
      ["brew", "upgrade", "domovikfuture/tap/herald"],
      ["herald", "service", "restart"],
    ]);

    const noRestartCalls: string[][] = [];
    const noRestart = await runUpgrade({
      currentVersion: "0.16.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.16.0/bin/herald",
      noRestart: true,
      fetch: makeRegistryFetch("0.17.0"),
      runCommand: (cmd) => {
        noRestartCalls.push(cmd);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(noRestart.ok).toBe(true);
    expect(noRestart.restarted).toBe(false);
    expect(noRestartCalls.length).toBe(2);

    const denied = await runUpgrade({
      currentVersion: "0.16.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.16.0/bin/herald",
      fetch: makeRegistryFetch("0.17.0"),
      runCommand: () => ({ exitCode: 1, stdout: "", stderr: "Error: /opt/homebrew is not writable" }),
    });
    expect(denied.ok).toBe(false);
    expect(denied.hint).toContain("owns Homebrew");
  });

  test("homebrew upgrade with installed service runs service install to refresh launcher/plist and falls back safely", async () => {
    // 1. Dry-run plans `herald service install` when serviceInstalled=true (and forwards --home when set)
    const dry = await runUpgrade({
      currentVersion: "0.19.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.19.0/bin/herald",
      homeDir: "/tmp/custom-herald",
      serviceInstalled: true,
      dryRun: true,
      fetch: makeRegistryFetch("0.20.0"),
    });
    expect(dry.ok).toBe(true);
    expect(dry.plannedCommands).toEqual([
      ["brew", "update"],
      ["brew", "upgrade", "domovikfuture/tap/herald"],
      ["herald", "--home", "/tmp/custom-herald", "service", "install"],
    ]);

    // 2. Happy path: `herald service install` succeeds -> daemon updated and restarted
    const installCalls: string[][] = [];
    const installedOk = await runUpgrade({
      currentVersion: "0.19.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.19.0/bin/herald",
      serviceInstalled: true,
      fetch: makeRegistryFetch("0.20.0"),
      runCommand: (cmd) => {
        installCalls.push(cmd);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(installedOk.ok).toBe(true);
    expect(installedOk.restarted).toBe(true);
    expect(installedOk.hint).toBeUndefined();
    expect(installCalls).toEqual([
      ["brew", "update"],
      ["brew", "upgrade", "domovikfuture/tap/herald"],
      ["herald", "service", "install"],
    ]);

    // 3. Fallback: if `herald service install` fails, `herald service restart` recovers without leaving daemon stopped
    const fallbackCalls: string[][] = [];
    const fallbackOk = await runUpgrade({
      currentVersion: "0.19.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.19.0/bin/herald",
      serviceInstalled: true,
      fetch: makeRegistryFetch("0.20.0"),
      runCommand: (cmd) => {
        fallbackCalls.push(cmd);
        if (cmd[1] === "service" && cmd[2] === "install") {
          return { exitCode: 1, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(fallbackOk.ok).toBe(true);
    expect(fallbackOk.restarted).toBe(true);
    expect(fallbackOk.hint).toContain("fell back to `herald service restart`");
    expect(fallbackCalls).toEqual([
      ["brew", "update"],
      ["brew", "upgrade", "domovikfuture/tap/herald"],
      ["herald", "service", "install"],
      ["herald", "service", "restart"],
    ]);

    // 4. Both `service install` and fallback `service restart` fail -> warns clearly with redacted detail
    const SECRET = "secret-bot-token-xyz";
    const bothFailed = await runUpgrade({
      currentVersion: "0.19.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.19.0/bin/herald",
      serviceInstalled: true,
      secrets: [SECRET],
      fetch: makeRegistryFetch("0.20.0"),
      runCommand: (cmd) => {
        if (cmd[1] === "service") {
          return { exitCode: 1, stdout: "", stderr: `Bootstrap failed: 5 (${SECRET})` };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(bothFailed.ok).toBe(true);
    expect(bothFailed.restarted).toBe(false);
    expect(bothFailed.message).toContain("warning: daemon restart failed");
    expect(bothFailed.hint).toContain("herald service install && herald service status");
    expect(bothFailed.hint).not.toContain(SECRET);
    expect(bothFailed.hint).toContain("[REDACTED]");

    // 5. serviceInstalled=false skips service reload entirely
    const noServiceCalls: string[][] = [];
    const noService = await runUpgrade({
      currentVersion: "0.19.0",
      execPath: "/opt/homebrew/bin/herald",
      realpath: () => "/opt/homebrew/Cellar/herald/0.19.0/bin/herald",
      serviceInstalled: false,
      fetch: makeRegistryFetch("0.20.0"),
      runCommand: (cmd) => {
        noServiceCalls.push(cmd);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(noService.ok).toBe(true);
    expect(noService.restarted).toBe(false);
    expect(noServiceCalls).toEqual([
      ["brew", "update"],
      ["brew", "upgrade", "domovikfuture/tap/herald"],
    ]);
  });

  test("standalone upgrade verifies SHA-256, rejects tamper, and swaps binary + examples", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "herald-upg-"));
    try {
      const fakeExec = path.join(dir, "herald");
      writeFileSync(fakeExec, "old-binary");
      const fakeArchive = new Uint8Array([1, 2, 3, 4, 5]);
      const goodHash = sha256(fakeArchive);

      // Tampered checksum rejected before extraction
      const tampered = await runUpgrade({
        currentVersion: "0.16.0",
        targetVersion: "0.17.0",
        execPath: fakeExec,
        realpath: (p) => p,
        isStandalone: true,
        platform: "linux",
        arch: "x64",
        fetch: (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith("SHA256SUMS")) {
            return new Response(`${"0".repeat(64)}  herald-linux-x64.tar.gz\n`, { status: 200 });
          }
          return new Response(fakeArchive, { status: 200 });
        }) as typeof fetch,
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.message).toContain("SHA-256 mismatch");
      expect(readFileSync(fakeExec, "utf8")).toBe("old-binary");

      // Valid checksum swaps binary and refreshes examples/
      const ok = await runUpgrade({
        currentVersion: "0.16.0",
        targetVersion: "0.17.0",
        execPath: fakeExec,
        realpath: (p) => p,
        isStandalone: true,
        platform: "linux",
        arch: "x64",
        noRestart: true,
        fetch: (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith("SHA256SUMS")) {
            return new Response(`${goodHash}  herald-linux-x64.tar.gz\n`, { status: 200 });
          }
          return new Response(fakeArchive, { status: 200 });
        }) as typeof fetch,
        runCommand: (cmd) => {
          if (cmd[0] === "tar") {
            const extractDir = cmd[4]!;
            const root = path.join(extractDir, "herald-linux-x64");
            mkdirSync(path.join(root, "examples"), { recursive: true });
            writeFileSync(path.join(root, "herald"), "new-binary-0.17.0");
            writeFileSync(path.join(root, "examples", "sample.json"), "{}");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(ok.ok).toBe(true);
      expect(ok.status).toBe("upgraded");
      expect(readFileSync(fakeExec, "utf8")).toBe("new-binary-0.17.0");
      expect(readFileSync(path.join(dir, "examples", "sample.json"), "utf8")).toBe("{}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI `herald upgrade --dry-run --json` detects installed launchd plist and plans service install", async () => {
    const osHome = mkdtempSync(path.join(tmpdir(), "herald-upg-cli-"));
    try {
      const hubHome = path.join(osHome, ".herald");
      mkdirSync(hubHome, { recursive: true });
      writeFileSync(
        path.join(hubHome, "config.json"),
        JSON.stringify({
          profile: "work",
          wsPort: 47310,
          telegram: { allowedUserIds: [123456] },
          models: {},
          runtime: {
            maxInProgress: 1,
            acpIdleTimeoutSec: 900,
            taskTimeoutSec: 3600,
            approvalTimeoutSec: 1800,
            quotaBackoffSec: 900,
          },
          execution: { mode: "single-pass", maxJudgeRounds: 2, finalizerCommand: "" },
          guardrails: {
            autoAllowReadInsideWorkspace: true,
            autoAllowSafeTools: [],
            requireApprovalPatterns: [],
            denyPatterns: [],
          },
          projects: [{ slug: "demo", name: "Demo", paths: [osHome], defaultBranch: "main" }],
          cronJobs: [],
        }),
      );

      const makeIo = (): CliIO & { out: () => string; err: () => string } => {
        let stdout = "";
        let stderr = "";
        return {
          stdin: {} as unknown as NodeJS.ReadableStream,
          stdout: { write: (chunk: string) => { stdout += chunk; } } as unknown as NodeJS.WriteStream,
          stderr: { write: (chunk: string) => { stderr += chunk; } } as unknown as NodeJS.WriteStream,
          env: { HOME: osHome },
          platform: "darwin",
          bunPath: "/opt/homebrew/bin/herald",
          fetch: makeRegistryFetch("99.0.0"),
          out: () => stdout,
          err: () => stderr,
        };
      };

      // Without plist on disk -> serviceInstalled=false -> no service command planned
      const ioNoPlist = makeIo();
      const codeNoPlist = await runCli(["--home", hubHome, "upgrade", "--dry-run", "--json"], ioNoPlist);
      expect(codeNoPlist).toBe(0);
      const parsedNoPlist = JSON.parse(ioNoPlist.out()) as { plannedCommands?: string[][] };
      expect(parsedNoPlist.plannedCommands).toEqual([
        ["brew", "update"],
        ["brew", "upgrade", "domovikfuture/tap/herald"],
      ]);

      // With launchd plist on disk -> serviceInstalled=true -> plans `herald --home <hubHome> service install`
      const plistPath = launchAgentPath(osHome, "work");
      mkdirSync(path.dirname(plistPath), { recursive: true });
      writeFileSync(plistPath, "<plist/>", { mode: 0o600 });

      const ioWithPlist = makeIo();
      const codeWithPlist = await runCli(["--home", hubHome, "upgrade", "--dry-run", "--json"], ioWithPlist);
      expect(codeWithPlist).toBe(0);
      const parsedWithPlist = JSON.parse(ioWithPlist.out()) as { plannedCommands?: string[][] };
      expect(parsedWithPlist.plannedCommands).toEqual([
        ["brew", "update"],
        ["brew", "upgrade", "domovikfuture/tap/herald"],
        ["herald", "--home", hubHome, "service", "install"],
      ]);
    } finally {
      rmSync(osHome, { recursive: true, force: true });
    }
  });
});
