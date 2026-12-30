import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  isMacosLauncherPath,
  MACOS_LAUNCHER_ABI_VERSION,
  MACOS_LAUNCHER_BUNDLE_ID,
  ensureMacosLauncherApp,
  macosLauncherAppPath,
  macosLauncherExecutablePath,
  renderMacosLauncherInfoPlist,
  wrapCommandWithMacosLauncher,
} from "../src/service/macos-launcher";
import { isStaleCellarPath, resolveStableExecutablePath, standaloneServiceCommand } from "../src/service/command";
import { parseLaunchdProgramArguments, renderLaunchdPlist } from "../src/service/launchd";

describe("resolveStableExecutablePath", () => {
  test("maps ARM64 Homebrew Cellar path to /opt/homebrew/bin symlink when pointing to same binary", () => {
    const cellar = "/opt/homebrew/Cellar/herald/0.9.2/bin/herald";
    const stable = "/opt/homebrew/bin/herald";
    const got = resolveStableExecutablePath(cellar, {
      exists: (p) => p === stable,
      realpath: () => cellar,
    });
    expect(got).toBe(stable);
  });

  test("maps Intel Homebrew Cellar path to /usr/local/opt/<formula>/bin/<bin> when /usr/local/bin link absent", () => {
    const cellar = "/usr/local/Cellar/herald/0.9.2/bin/herald";
    const optLink = "/usr/local/opt/herald/bin/herald";
    const got = resolveStableExecutablePath(cellar, {
      exists: (p) => p === optLink,
      realpath: () => cellar,
    });
    expect(got).toBe(optLink);
  });

  test("leaves non-Cellar paths untouched", () => {
    expect(resolveStableExecutablePath("/usr/local/bin/herald")).toBe("/usr/local/bin/herald");
    expect(resolveStableExecutablePath("/opt/herald/bin/herald")).toBe("/opt/herald/bin/herald");
  });

  test("falls back to original Cellar path when no symlink resolves to it", () => {
    const cellar = "/opt/homebrew/Cellar/herald/0.9.2/bin/herald";
    const got = resolveStableExecutablePath(cellar, {
      exists: () => false,
      realpath: () => cellar,
    });
    expect(got).toBe(cellar);
  });

  test("isStaleCellarPath detects versioned Homebrew Cellar binaries", () => {
    expect(isStaleCellarPath("/opt/homebrew/Cellar/herald/0.8.1/bin/herald")).toBe(true);
    expect(isStaleCellarPath("/usr/local/Cellar/herald/0.9.2/bin/herald")).toBe(true);
    expect(isStaleCellarPath("/opt/homebrew/bin/herald")).toBe(false);
    expect(isStaleCellarPath("/Users/someone/Library/Application Support/Herald/Herald.app/Contents/MacOS/Herald")).toBe(false);
  });

  test("standaloneServiceCommand keeps non-Cellar path unchanged", () => {
    expect(standaloneServiceCommand("/opt/herald/bin/herald", "/tmp/h")).toEqual({
      program: "/opt/herald/bin/herald",
      args: ["daemon", "--home", "/tmp/h"],
    });
  });
});

describe("macos-launcher", () => {
  test("renders valid Info.plist with LSUIElement and folder usage descriptions", () => {
    const xml = renderMacosLauncherInfoPlist();
    expect(xml).toContain(`<string>${MACOS_LAUNCHER_BUNDLE_ID}</string>`);
    expect(xml).toContain("<key>LSUIElement</key>");
    expect(xml).toContain("<true/>");
    expect(xml).toContain("<key>NSDesktopFolderUsageDescription</key>");
    expect(xml).toContain("<key>NSDocumentsFolderUsageDescription</key>");
    expect(xml).toContain("<key>NSDownloadsFolderUsageDescription</key>");
    expect(xml).toContain("<key>NSNetworkVolumesUsageDescription</key>");
    expect(xml).toContain(`<string>${MACOS_LAUNCHER_ABI_VERSION}</string>`);
  });

  test("wrapCommandWithMacosLauncher prepends launcher executable", () => {
    const wrapped = wrapCommandWithMacosLauncher(
      { program: "/opt/homebrew/bin/herald", args: ["daemon", "--home", "/tmp/h"] },
      "/tmp/Herald.app/Contents/MacOS/Herald",
    );
    expect(wrapped).toEqual({
      program: "/tmp/Herald.app/Contents/MacOS/Herald",
      args: ["/opt/homebrew/bin/herald", "daemon", "--home", "/tmp/h"],
    });
    expect(isMacosLauncherPath(wrapped.program)).toBe(true);
    expect(isMacosLauncherPath("/opt/homebrew/bin/herald")).toBe(false);
  });

  test("returns null on non-darwin", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "herald-launcher-test-"));
    try {
      expect(ensureMacosLauncherApp({ osHomeDir: tmp, platform: "linux" })).toBeNull();
      expect(existsSync(macosLauncherAppPath(tmp))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("returns null when no compiler is available", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "herald-launcher-test-"));
    try {
      expect(
        ensureMacosLauncherApp({ osHomeDir: tmp, platform: "darwin", findCompiler: () => null }),
      ).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  if (process.platform === "darwin") {
    test("compiles once, preserves binary across repeat calls, spawns child, and forwards SIGTERM", async () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "herald-launcher-darwin-"));
      try {
        const first = ensureMacosLauncherApp({ osHomeDir: tmp, platform: "darwin" });
        expect(first).not.toBeNull();
        expect(first!.created).toBe(true);
        const exe = macosLauncherExecutablePath(tmp);
        expect(existsSync(exe)).toBe(true);
        const bytesBefore = readFileSync(exe);
        const mtimeBefore = statSync(exe).mtimeMs;

        // Second call MUST be a strict no-op (never recompile, preserving CDHash / TCC).
        const second = ensureMacosLauncherApp({ osHomeDir: tmp, platform: "darwin" });
        expect(second).not.toBeNull();
        expect(second!.created).toBe(false);
        expect(statSync(exe).mtimeMs).toBe(mtimeBefore);
        expect(readFileSync(exe).equals(bytesBefore)).toBe(true);

        // Exit code propagation.
        const exitProc = Bun.spawn([exe, "/bin/sh", "-c", "exit 42"], { stdout: "ignore", stderr: "ignore" });
        expect(await exitProc.exited).toBe(42);

        // SIGTERM forwarding (wait for child readiness before signalling).
        const readyFile = path.join(tmp, "ready");
        const markerFile = path.join(tmp, "term-received");
        const scriptPath = path.join(tmp, "trap.sh");
        writeFileSync(
          scriptPath,
          `#!/bin/sh\ntrap 'echo ok > "${markerFile}"; exit 0' TERM\necho ready > "${readyFile}"\nsleep 10 &\nwait $!\n`,
          { mode: 0o755 },
        );
        const child = Bun.spawn([exe, scriptPath], { stdout: "ignore", stderr: "ignore" });
        for (let i = 0; i < 40 && !existsSync(readyFile); i += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(existsSync(readyFile)).toBe(true);
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        expect(readFileSync(markerFile, "utf8").trim()).toBe("ok");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
});

describe("launchd plist parsing and optional launcher fields", () => {
  test("omits AssociatedBundleIdentifiers and keeps Background ProcessType by default", () => {
    const plist = renderLaunchdPlist({
      osHomeDir: "/Users/someone",
      hubHomeDir: "/Users/someone/.herald",
      profile: "work",
      nodeBinDir: "/opt/node/bin",
      command: { program: "/opt/homebrew/bin/herald", args: ["daemon", "--home", "/Users/someone/.herald"] },
    });
    expect(plist).not.toContain("AssociatedBundleIdentifiers");
    expect(plist).toContain("<string>Background</string>");
    expect(parseLaunchdProgramArguments(plist)).toEqual([
      "/opt/homebrew/bin/herald",
      "daemon",
      "--home",
      "/Users/someone/.herald",
    ]);
  });

  test("emits AssociatedBundleIdentifiers and Interactive ProcessType when provided", () => {
    const plist = renderLaunchdPlist({
      osHomeDir: "/Users/someone",
      hubHomeDir: "/Users/someone/.herald",
      profile: "work",
      nodeBinDir: "/opt/node/bin",
      command: {
        program: "/Users/someone/Library/Application Support/Herald/Herald.app/Contents/MacOS/Herald",
        args: ["/opt/homebrew/bin/herald", "daemon", "--home", "/Users/someone/.herald"],
      },
      associatedBundleIdentifier: MACOS_LAUNCHER_BUNDLE_ID,
      processType: "Interactive",
    });
    expect(plist).toContain("<key>AssociatedBundleIdentifiers</key>");
    expect(plist).toContain(`<string>${MACOS_LAUNCHER_BUNDLE_ID}</string>`);
    expect(plist).toContain("<string>Interactive</string>");
    expect(parseLaunchdProgramArguments(plist)).toEqual([
      "/Users/someone/Library/Application Support/Herald/Herald.app/Contents/MacOS/Herald",
      "/opt/homebrew/bin/herald",
      "daemon",
      "--home",
      "/Users/someone/.herald",
    ]);
  });
});
