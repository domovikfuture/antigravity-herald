// Persistent macOS .app launcher for launchd (TCC stability across upgrades).
//
// macOS TCC (Files & Folders / Full Disk Access) keys permissions on the
// launching binary's code signature (CDHash). Because Homebrew replaces an
// ad-hoc-signed binary on every `brew upgrade`, launchd jobs pointing directly
// at the CLI lose access to ~/Desktop, ~/Documents and ~/Downloads on every
// update.
//
// This module compiles a tiny, dependency-free POSIX launcher binary once into
// `~/Library/Application Support/Herald/Herald.app` and NEVER overwrites it
// while its ABI version matches. The launcher stays alive as the parent
// process via `posix_spawn` + `waitpid`, forwarding SIGTERM/SIGINT/SIGHUP so
// launchd stop/restart remain clean while macOS attributes TCC grants to the
// stable `Herald.app` bundle.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ServiceCommand } from "./command";

export const MACOS_LAUNCHER_BUNDLE_ID = "io.github.domovikfuture.herald";
export const MACOS_LAUNCHER_ABI_VERSION = "1";

const ABI_STAMP_REL = path.join("Contents", "Resources", ".launcher-abi");

/** Path to the persistent launcher bundle: `<osHome>/Library/Application Support/Herald/Herald.app`. */
export function macosLauncherAppPath(osHomeDir: string): string {
  return path.join(osHomeDir, "Library", "Application Support", "Herald", "Herald.app");
}

/** Path to the Mach-O executable inside `Herald.app`. */
export function macosLauncherExecutablePath(osHomeDir: string): string {
  return path.join(macosLauncherAppPath(osHomeDir), "Contents", "MacOS", "Herald");
}

/** True when `programPath` points to a `Herald.app` launcher executable. */
export function isMacosLauncherPath(programPath: string): boolean {
  return programPath.endsWith("/Herald.app/Contents/MacOS/Herald");
}

/** Wraps a `ServiceCommand` so `Herald.app` spawns the real binary and stays alive as its parent. */
export function wrapCommandWithMacosLauncher(
  command: ServiceCommand,
  launcherExecutablePath: string,
): ServiceCommand {
  return {
    program: launcherExecutablePath,
    args: [command.program, ...command.args],
  };
}

/** Pure XML renderer for `Herald.app/Contents/Info.plist`. */
export function renderMacosLauncherInfoPlist(): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>CFBundleDevelopmentRegion</key>`,
    `  <string>en</string>`,
    `  <key>CFBundleDisplayName</key>`,
    `  <string>Herald</string>`,
    `  <key>CFBundleExecutable</key>`,
    `  <string>Herald</string>`,
    `  <key>CFBundleIdentifier</key>`,
    `  <string>${MACOS_LAUNCHER_BUNDLE_ID}</string>`,
    `  <key>CFBundleInfoDictionaryVersion</key>`,
    `  <string>6.0</string>`,
    `  <key>CFBundleName</key>`,
    `  <string>Herald</string>`,
    `  <key>CFBundlePackageType</key>`,
    `  <string>APPL</string>`,
    `  <key>CFBundleShortVersionString</key>`,
    `  <string>1.0</string>`,
    `  <key>CFBundleVersion</key>`,
    `  <string>${MACOS_LAUNCHER_ABI_VERSION}</string>`,
    `  <key>LSUIElement</key>`,
    `  <true/>`,
    `  <key>NSDesktopFolderUsageDescription</key>`,
    `  <string>Herald needs access to your Desktop folder to work in repositories stored there.</string>`,
    `  <key>NSDocumentsFolderUsageDescription</key>`,
    `  <string>Herald needs access to your Documents folder to work in repositories stored there.</string>`,
    `  <key>NSDownloadsFolderUsageDescription</key>`,
    `  <string>Herald needs access to your Downloads folder to work in repositories stored there.</string>`,
    `  <key>NSNetworkVolumesUsageDescription</key>`,
    `  <string>Herald needs access to network volumes when working with repositories or files stored there.</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/** Tiny POSIX C supervisor that spawns `argv[1..]` and forwards termination signals. */
export const MACOS_LAUNCHER_C_SOURCE = `#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static volatile sig_atomic_t g_child_pid = -1;

static void forward_signal(int sig) {
  int saved_errno = errno;
  pid_t pid = (pid_t)g_child_pid;
  if (pid > 0) {
    kill(pid, sig);
  }
  errno = saved_errno;
}

static void install_handler(int sig) {
  struct sigaction sa;
  sa.sa_handler = forward_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART;
  sigaction(sig, &sa, NULL);
}

int main(int argc, char *argv[]) {
  if (argc < 2) {
    fprintf(stderr, "Herald launcher: missing target executable\\n");
    return 2;
  }

  install_handler(SIGTERM);
  install_handler(SIGINT);
  install_handler(SIGHUP);

  /* Block termination signals around posix_spawn + storing g_child_pid so a
   * signal arriving before g_child_pid is published is never silently dropped. */
  sigset_t block_mask, old_mask;
  sigemptyset(&block_mask);
  sigaddset(&block_mask, SIGTERM);
  sigaddset(&block_mask, SIGINT);
  sigaddset(&block_mask, SIGHUP);
  sigprocmask(SIG_BLOCK, &block_mask, &old_mask);

  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK);
  posix_spawnattr_setsigmask(&attr, &old_mask);

  pid_t pid = -1;
  int spawn_err = posix_spawn(&pid, argv[1], NULL, &attr, &argv[1], environ);
  posix_spawnattr_destroy(&attr);
  if (spawn_err != 0) {
    sigprocmask(SIG_SETMASK, &old_mask, NULL);
    errno = spawn_err;
    perror("Herald launcher: posix_spawn failed");
    return 127;
  }
  g_child_pid = (sig_atomic_t)pid;
  sigprocmask(SIG_SETMASK, &old_mask, NULL);

  int status = 0;
  for (;;) {
    pid_t waited = waitpid(pid, &status, 0);
    if (waited < 0) {
      if (errno == EINTR) continue;
      perror("Herald launcher: waitpid failed");
      return 1;
    }
    break;
  }

  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}
`;

export interface MacosLauncherInfo {
  appPath: string;
  executablePath: string;
  bundleId: string;
  created: boolean;
}

export interface EnsureMacosLauncherOptions {
  osHomeDir: string;
  platform?: NodeJS.Platform;
  force?: boolean;
  findCompiler?: () => string | null;
  runCmd?: (argv: string[]) => { code: number; stderr: string };
}

function defaultFindCompiler(): string | null {
  // Check xcode-select first so we never trigger macOS's CLT install GUI popup
  // by invoking the /usr/bin/clang stub when Command Line Tools are absent.
  if (process.platform === "darwin" && existsSync("/usr/bin/xcode-select")) {
    try {
      const sel = Bun.spawnSync(["/usr/bin/xcode-select", "-p"], { stdout: "pipe", stderr: "ignore" });
      if (sel.exitCode !== 0 || sel.stdout.toString().trim().length === 0) {
        return null;
      }
    } catch {
      return null;
    }
  }
  if (existsSync("/usr/bin/clang")) return "/usr/bin/clang";
  try {
    const res = Bun.spawnSync(["which", "clang"], { stdout: "pipe", stderr: "ignore" });
    if (res.exitCode === 0) {
      const found = res.stdout.toString().trim();
      return found.length > 0 ? found : null;
    }
  } catch {
    // ignore
  }
  return null;
}

function defaultRunCmd(argv: string[]): { code: number; stderr: string } {
  try {
    const res = Bun.spawnSync(argv, { stdout: "ignore", stderr: "pipe" });
    return { code: res.exitCode ?? 1, stderr: res.stderr.toString().trim() };
  } catch (err) {
    return { code: 127, stderr: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Ensures the persistent `Herald.app` launcher exists on macOS.
 *
 * Strictly idempotent: once built for the current ABI version, the Mach-O
 * binary is NOT touched on subsequent calls so its CDHash and macOS TCC
 * permissions survive every `brew upgrade herald`.
 *
 * Returns `null` on non-macOS or when no C compiler (`clang`) is available,
 * allowing callers to fall back gracefully to the direct stable binary.
 */
export function ensureMacosLauncherApp(opts: EnsureMacosLauncherOptions): MacosLauncherInfo | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const appPath = macosLauncherAppPath(opts.osHomeDir);
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");
  const executablePath = path.join(macosDir, "Herald");
  const infoPlistPath = path.join(contentsDir, "Info.plist");
  const abiStampPath = path.join(appPath, ABI_STAMP_REL);

  if (!opts.force && existsSync(executablePath) && existsSync(infoPlistPath) && existsSync(abiStampPath)) {
    try {
      const stamp = readFileSync(abiStampPath, "utf8").trim();
      if (stamp === MACOS_LAUNCHER_ABI_VERSION) {
        return {
          appPath,
          executablePath,
          bundleId: MACOS_LAUNCHER_BUNDLE_ID,
          created: false,
        };
      }
    } catch {
      // Unreadable stamp -> rebuild below.
    }
  }

  const findCompiler = opts.findCompiler ?? defaultFindCompiler;
  const compiler = findCompiler();
  if (compiler === null) return null;

  const runCmd = opts.runCmd ?? defaultRunCmd;
  const appExisted = existsSync(appPath);
  mkdirSync(macosDir, { recursive: true, mode: 0o755 });
  mkdirSync(resourcesDir, { recursive: true, mode: 0o755 });

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herald-launcher-"));
  const srcPath = path.join(tmpDir, "launcher.c");
  const tmpBinPath = path.join(macosDir, `.Herald.tmp.${process.pid}.${Date.now()}`);

  let succeeded = false;
  try {
    writeFileSync(srcPath, MACOS_LAUNCHER_C_SOURCE, { mode: 0o600 });
    const compile = runCmd([compiler, "-O2", "-Wall", "-Wextra", "-Werror", srcPath, "-o", tmpBinPath]);
    if (compile.code !== 0) {
      return null;
    }
    chmodSync(tmpBinPath, 0o755);
    writeFileSync(infoPlistPath, renderMacosLauncherInfoPlist(), { mode: 0o644 });
    renameSync(tmpBinPath, executablePath);

    // Require codesign to succeed when present so we never latch a mis-signed bundle.
    if (existsSync("/usr/bin/codesign")) {
      const sign = runCmd([
        "/usr/bin/codesign",
        "--force",
        "--sign",
        "-",
        "--identifier",
        MACOS_LAUNCHER_BUNDLE_ID,
        appPath,
      ]);
      if (sign.code !== 0) {
        return null;
      }
    }
    writeFileSync(abiStampPath, `${MACOS_LAUNCHER_ABI_VERSION}\n`, { mode: 0o644 });
    succeeded = true;
  } finally {
    rmSync(tmpBinPath, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
    if (!succeeded && !appExisted) {
      rmSync(appPath, { recursive: true, force: true });
    }
  }

  return {
    appPath,
    executablePath,
    bundleId: MACOS_LAUNCHER_BUNDLE_ID,
    created: true,
  };
}
