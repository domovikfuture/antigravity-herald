// Self-upgrade engine for `herald upgrade`.
//
// Detects how Herald was installed (Homebrew formula, standalone GitHub
// Release binary, or source checkout), verifies SHA-256 checksums for
// standalone archives matching `.github/workflows/release.yml` layout
// (`herald-darwin-*.zip`, `herald-linux-*.tar.gz`, `SHA256SUMS`), never invokes
// a shell (`spawnSync` argv-safe), and never mutates a git source checkout.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { detectStandalone } from "./paths";
import { redactSecrets } from "./redact";
import { isStaleCellarPath } from "./service/command";
import {
  isLaunchdPlistUnchanged,
  launchAgentPath,
  launchctlServiceAction,
  launchTransientLaunchdReloader,
  parseLaunchdProgramArguments,
  type LaunchctlRunner,
} from "./service/launchd";
import { checkForUpdate, compareSemver } from "./update-check";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";

export const HERALD_GITHUB_REPO = "domovikfuture/antigravity-herald";
export const HERALD_HOMEBREW_FORMULA = "domovikfuture/tap/herald";
export const UPGRADE_PENDING_FILENAME = "upgrade-pending.json";
export const DEFAULT_DEFERRED_RESTART_DELAY_MS = 1500;
export const HOMEBREW_UPGRADE_ENV: Readonly<Record<string, string>> = {
  HOMEBREW_NO_INSTALL_CLEANUP: "1",
};

export type InstallMethod = "homebrew" | "standalone" | "source";

export interface UpgradeCommandOptions {
  env?: Record<string, string>;
}

export interface UpgradeCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type UpgradeCommandRunner = (
  cmd: string[],
  opts?: UpgradeCommandOptions,
) => UpgradeCommandResult;

export interface UpgradePendingReceipt {
  fromVersion: string;
  toVersion: string;
  requestedAt: string | number;
}

export interface RunUpgradeOptions {
  currentVersion?: string;
  targetVersion?: string;
  execPath?: string;
  homeDir?: string;
  /** Directory where `upgrade-pending.json` is written before restarting the daemon. */
  receiptHomeDir?: string;
  platform?: string;
  arch?: string;
  dryRun?: boolean;
  checkOnly?: boolean;
  force?: boolean;
  noRestart?: boolean;
  serviceInstalled?: boolean;
  fetch?: typeof fetch;
  runCommand?: UpgradeCommandRunner;
  realpath?: (p: string) => string;
  isStandalone?: boolean;
  secrets?: string[];
  nowSec?: () => number;
}

export interface UpgradeResult {
  ok: boolean;
  status: "up-to-date" | "dry-run" | "upgraded" | "source-manual" | "error";
  method: InstallMethod;
  current: string;
  latest?: string;
  target?: string;
  restarted?: boolean;
  plannedCommands?: string[][];
  message: string;
  hint?: string;
}

function defaultRunCommand(cmd: string[], opts?: UpgradeCommandOptions): UpgradeCommandResult {
  const proc = spawnSync(cmd[0]!, cmd.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
  });
  return {
    exitCode: proc.status ?? (proc.error ? 127 : 1),
    stdout: typeof proc.stdout === "string" ? proc.stdout : "",
    stderr: typeof proc.stderr === "string" ? proc.stderr : proc.error?.message ?? "",
  };
}

/** Path to the post-restart upgrade receipt (`<homeDir>/upgrade-pending.json`). */
export function upgradePendingPath(homeDir: string): string {
  return path.join(homeDir, UPGRADE_PENDING_FILENAME);
}

/**
 * Atomically writes `<homeDir>/upgrade-pending.json` (mode `0600`) before
 * triggering a daemon restart so the newly started daemon can confirm the
 * upgrade in Telegram and TUI.
 */
export function writeUpgradePendingReceipt(
  homeDir: string,
  receipt: { fromVersion: string; toVersion: string; requestedAt?: string | number },
): string {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const targetPath = upgradePendingPath(homeDir);
  const tmpPath = path.join(
    homeDir,
    `.${UPGRADE_PENDING_FILENAME}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  const payload: UpgradePendingReceipt = {
    fromVersion: normalizeVersionTag(receipt.fromVersion),
    toVersion: normalizeVersionTag(receipt.toVersion),
    requestedAt: receipt.requestedAt ?? new Date().toISOString(),
  };
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  return targetPath;
}

/**
 * Reads and deletes `<homeDir>/upgrade-pending.json` on daemon startup.
 * Returns `null` when no valid receipt is present (malformed files are removed
 * so they never loop across restarts).
 */
export function consumeUpgradePendingReceipt(homeDir: string): UpgradePendingReceipt | null {
  const targetPath = upgradePendingPath(homeDir);
  if (!existsSync(targetPath)) return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(targetPath, "utf8")) as unknown;
  } catch {
    parsed = null;
  } finally {
    try {
      rmSync(targetPath, { force: true });
    } catch {
      // Best-effort removal so a corrupt/stale receipt never loops.
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.fromVersion !== "string" || typeof rec.toVersion !== "string") return null;
  const fromVersion = normalizeVersionTag(rec.fromVersion);
  const toVersion = normalizeVersionTag(rec.toVersion);
  if (fromVersion.length === 0 || toVersion.length === 0) return null;
  const requestedAt =
    typeof rec.requestedAt === "string" || typeof rec.requestedAt === "number"
      ? rec.requestedAt
      : "";
  return { fromVersion, toVersion, requestedAt };
}

/** Formats the post-restart confirmation (or mismatch warning) posted to Telegram & TUI. */
export function formatUpgradeStartupNotice(
  receipt: UpgradePendingReceipt,
  runningVersion: string = CLI_VERSION,
): string {
  const running = normalizeVersionTag(runningVersion);
  const from = normalizeVersionTag(receipt.fromVersion);
  const to = normalizeVersionTag(receipt.toVersion);
  if (running === to) {
    return `✅ Herald updated: v${from} -> v${to} (daemon restarted and ready)`;
  }
  return `⚠️ Herald restarted, but running version is v${running} (expected v${to}, previous v${from}). Run \`herald service install\` to refresh the service binary.`;
}

export interface DeferredRestartOptions {
  homeDir: string;
  profile: string;
  osHomeDir: string;
  method: InstallMethod;
  execPath?: string;
  platform?: string;
  delayMs?: number;
  /** Optional expected launchd plist XML; when omitted, checks whether the on-disk plist already uses a non-Cellar executable. */
  expectedPlistXml?: string;
  runLaunchctl?: LaunchctlRunner;
  spawnDetached?: (cmd: string[]) => void;
  tempDir?: string;
  nonce?: string;
  log?: (message: string) => void;
}

export interface DeferredRestartOutcome {
  ok: boolean;
  strategy: "launchd-kickstart" | "launchd-transient-reloader" | "detached-restart" | "skipped";
  detail?: string;
}

export interface ScheduledDeferredRestart {
  delayMs: number;
  cancel: () => void;
  promise: Promise<DeferredRestartOutcome>;
}

function defaultSpawnDetached(cmd: string[]): void {
  const child = spawn(cmd[0]!, cmd.slice(1), {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

/**
 * Schedules a deadlock-free deferred daemon restart (default 1500ms after the
 * caller flushes its HTTP/Telegram/TUI response):
 * - macOS (`darwin`): if the installed launchd plist already exists and is
 *   up-to-date (matches `expectedPlistXml` when given, or uses a non-Cellar
 *   stable executable), uses `launchctl kickstart -k` directly (zero bootout/
 *   bootstrap); if the plist genuinely changed or pins a stale Cellar path,
 *   launches a one-shot transient launchd job outside `com.herald.<profile>`
 *   to run `herald --home <homeDir> service install` without deadlocking.
 * - Linux / other: spawns a detached `herald --home <homeDir> service restart`.
 */
export function scheduleDeferredServiceRestart(
  opts: DeferredRestartOptions,
): ScheduledDeferredRestart {
  const delayMs = Math.max(0, Math.floor(opts.delayMs ?? DEFAULT_DEFERRED_RESTART_DELAY_MS));
  const platform = opts.platform ?? process.platform;
  const heraldBin = opts.method === "homebrew" ? "herald" : (opts.execPath ?? process.execPath);
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolvePromise: (outcome: DeferredRestartOutcome) => void = () => {};
  const promise = new Promise<DeferredRestartOutcome>((resolve) => {
    resolvePromise = resolve;
  });

  const execute = async (): Promise<DeferredRestartOutcome> => {
    if (cancelled) return { ok: false, strategy: "skipped", detail: "cancelled" };
    try {
      if (platform === "darwin") {
        const plistPath = launchAgentPath(opts.osHomeDir, opts.profile);
        if (!existsSync(plistPath)) {
          return { ok: false, strategy: "skipped", detail: "launchd plist not installed" };
        }
        let plistUnchanged = false;
        if (opts.expectedPlistXml !== undefined) {
          plistUnchanged = isLaunchdPlistUnchanged(plistPath, opts.expectedPlistXml);
        } else {
          try {
            const raw = readFileSync(plistPath, "utf8");
            const progArgs = parseLaunchdProgramArguments(raw);
            plistUnchanged = progArgs.length > 0 && !progArgs.some((arg) => isStaleCellarPath(arg));
          } catch {
            plistUnchanged = false;
          }
        }

        if (plistUnchanged) {
          const res = await launchctlServiceAction("restart", {
            profile: opts.profile,
            osHomeDir: opts.osHomeDir,
            ...(opts.runLaunchctl ? { runLaunchctl: opts.runLaunchctl } : {}),
          });
          if (res.code === 0) {
            return { ok: true, strategy: "launchd-kickstart" };
          }
          const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim();
          opts.log?.(`deferred launchd kickstart failed: ${detail}`);
          return { ok: false, strategy: "launchd-kickstart", detail };
        }

        const reloader = await launchTransientLaunchdReloader({
          profile: opts.profile,
          hubHomeDir: opts.homeDir,
          heraldBin,
          action: "install",
          delayMs: 0,
          ...(opts.tempDir ? { tempDir: opts.tempDir } : {}),
          ...(opts.nonce ? { nonce: opts.nonce } : {}),
          ...(opts.runLaunchctl ? { runLaunchctl: opts.runLaunchctl } : {}),
        });
        if (reloader.bootstrap.code === 0) {
          return { ok: true, strategy: "launchd-transient-reloader" };
        }
        const detail = (
          reloader.bootstrap.stderr ||
          reloader.bootstrap.stdout ||
          `exit ${reloader.bootstrap.code}`
        ).trim();
        opts.log?.(`deferred transient launchd reloader failed: ${detail}`);
        return { ok: false, strategy: "launchd-transient-reloader", detail };
      }

      const spawner = opts.spawnDetached ?? defaultSpawnDetached;
      spawner(buildServiceCommand(heraldBin, "restart", opts.homeDir));
      return { ok: true, strategy: "detached-restart" };
    } catch (err) {
      const detail = errorMessage(err);
      opts.log?.(`deferred restart error: ${detail}`);
      return {
        ok: false,
        strategy: platform === "darwin" ? "launchd-kickstart" : "detached-restart",
        detail,
      };
    }
  };

  timer = setTimeout(() => {
    timer = null;
    void execute().then(resolvePromise);
  }, delayMs);
  timer.unref?.();

  return {
    delayMs,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolvePromise({ ok: false, strategy: "skipped", detail: "cancelled" });
    },
    promise,
  };
}

function isHomebrewPath(p: string): boolean {
  const norm = p.replaceAll("\\", "/");
  return (
    norm.includes("/Cellar/herald/") ||
    norm.includes("/opt/herald/") ||
    norm === "/opt/homebrew/bin/herald" ||
    norm === "/usr/local/bin/herald" ||
    norm.includes("/.linuxbrew/")
  );
}

/** Detects whether the current binary came from Homebrew, a standalone release archive, or a source checkout. */
export function detectInstallMethod(
  execPath: string = process.execPath,
  opts?: { realpath?: (p: string) => string; isStandalone?: boolean },
): InstallMethod {
  const rp = opts?.realpath ?? ((p: string) => realpathSync(p));
  let resolved = execPath;
  try {
    resolved = rp(execPath);
  } catch {
    resolved = execPath;
  }
  if (isHomebrewPath(execPath) || isHomebrewPath(resolved)) {
    return "homebrew";
  }
  const standalone = opts?.isStandalone ?? detectStandalone(execPath);
  return standalone ? "standalone" : "source";
}

/** Resolves the release asset stem and archive filename matching `.github/workflows/release.yml`. */
export function resolveReleaseAsset(
  platform: string = process.platform,
  arch: string = process.arch,
): { assetDir: string; archiveName: string; archiveKind: "zip" | "tar.gz" } | null {
  const osPart = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const archPart =
    arch === "arm64" || arch === "aarch64" ? "arm64" : arch === "x64" || arch === "x86_64" ? "x64" : null;
  if (!osPart || !archPart) return null;
  const assetDir = `herald-${osPart}-${archPart}`;
  if (osPart === "darwin") {
    return { assetDir, archiveName: `${assetDir}.zip`, archiveKind: "zip" };
  }
  return { assetDir, archiveName: `${assetDir}.tar.gz`, archiveKind: "tar.gz" };
}

/** Parses the expected SHA-256 hex digest for `fileName` from a `SHA256SUMS` file. */
export function parseSha256Sums(text: string, fileName: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const candidate = path.posix.basename(match[2]!.trim());
    if (candidate === fileName) return hash;
  }
  return null;
}

function normalizeVersionTag(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").toLowerCase();
}

function buildServiceCommand(
  bin: string,
  action: "install" | "restart",
  homeDir?: string,
): string[] {
  const trimmedHome = homeDir?.trim();
  return trimmedHome && trimmedHome.length > 0
    ? [bin, "--home", trimmedHome, "service", action]
    : [bin, "service", action];
}

function buildHomebrewCommands(
  includeReload: boolean,
  serviceInstalled: boolean | undefined,
  homeDir?: string,
): string[][] {
  const cmds: string[][] = [
    ["brew", "update"],
    ["brew", "upgrade", HERALD_HOMEBREW_FORMULA],
  ];
  if (includeReload) {
    const action = serviceInstalled === true ? "install" : "restart";
    cmds.push(buildServiceCommand("herald", action, homeDir));
  }
  return cmds;
}

function buildStandaloneHint(archiveName: string, target: string): string {
  return `Standalone archive: https://github.com/${HERALD_GITHUB_REPO}/releases/download/v${target}/${archiveName}`;
}

interface ServiceReloadResult {
  restarted: boolean;
  hint?: string;
}

function reloadServiceAfterUpgrade(
  runCommand: UpgradeCommandRunner,
  execPath: string,
  method: InstallMethod,
  shouldRestart: boolean,
  serviceInstalled: boolean | undefined,
  homeDir: string | undefined,
  redact: (s: string) => string,
): ServiceReloadResult {
  if (!shouldRestart) return { restarted: false };
  const bin = method === "homebrew" ? "herald" : execPath;

  if (method === "homebrew" && serviceInstalled === true) {
    // Re-run `service install` so the launcher/plist points to the updated
    // binary/launcher, and fall back to `service restart` if install fails so
    // the daemon is not left unloaded/stopped.
    const installRes = runCommand(buildServiceCommand(bin, "install", homeDir));
    if (installRes.exitCode === 0) {
      return { restarted: true };
    }
    const installDetail = redact(
      (installRes.stderr || installRes.stdout || `exit ${installRes.exitCode}`).trim(),
    ).slice(0, 240);

    const restartRes = runCommand(buildServiceCommand(bin, "restart", homeDir));
    if (restartRes.exitCode === 0) {
      return {
        restarted: true,
        hint: `\`herald service install\` failed (${installDetail}); fell back to \`herald service restart\`. Run \`herald service install\` later if the launcher or plist needs refreshing.`,
      };
    }
    const restartDetail = redact(
      (restartRes.stderr || restartRes.stdout || `exit ${restartRes.exitCode}`).trim(),
    ).slice(0, 240);
    return {
      restarted: false,
      hint: `Service reload failed: \`herald service install\` (${installDetail}) and fallback \`herald service restart\` (${restartDetail}). Run \`herald service install && herald service status\` to bring the daemon back up.`,
    };
  }

  const res = runCommand(buildServiceCommand(bin, "restart", homeDir));
  if (res.exitCode === 0) {
    return { restarted: true };
  }
  if (serviceInstalled === true) {
    const detail = redact((res.stderr || res.stdout || `exit ${res.exitCode}`).trim()).slice(0, 240);
    return {
      restarted: false,
      hint: `Service restart failed (${detail}). Run \`herald service restart && herald service status\` to ensure the daemon is running.`,
    };
  }
  return { restarted: false };
}

/** Checks for updates and upgrades the current Herald installation safely. */
export async function runUpgrade(opts: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  const current = normalizeVersionTag(opts.currentVersion ?? CLI_VERSION);
  const execPath = opts.execPath ?? process.execPath;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const fetchFn = opts.fetch ?? fetch;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const secrets = opts.secrets ?? [];
  const redact = (s: string): string => redactSecrets(s, secrets);
  const method = detectInstallMethod(execPath, {
    realpath: opts.realpath,
    isStandalone: opts.isStandalone,
  });

  let target: string;
  if (opts.targetVersion && opts.targetVersion.trim().length > 0) {
    target = normalizeVersionTag(opts.targetVersion);
  } else {
    const check = await checkForUpdate({
      currentVersion: current,
      fetch: fetchFn,
      force: true,
      nowSec: opts.nowSec,
    });
    if (check === null) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        message: "Could not reach npm registry to check for updates.",
      };
    }
    target = check.latest;
    if (!opts.force && compareSemver(current, target) >= 0) {
      return {
        ok: true,
        status: "up-to-date",
        method,
        current,
        latest: target,
        message: `herald is already up to date (v${current}).`,
      };
    }
  }

  if (method === "source") {
    return {
      ok: true,
      status: "source-manual",
      method,
      current,
      latest: target,
      target,
      message: `Update available: v${current} -> v${target} (source checkout detected; refusing to mutate git checkout).`,
      hint: "Pull updates in your checkout (`git pull && bun install`) or install globally (`npm install -g antigravity-herald@latest`).",
    };
  }

  const shouldRestart = !opts.noRestart && opts.serviceInstalled !== false;

  if (method === "homebrew") {
    const plannedCommands = buildHomebrewCommands(shouldRestart, opts.serviceInstalled, opts.homeDir);
    if (opts.dryRun || opts.checkOnly) {
      return {
        ok: true,
        status: "dry-run",
        method,
        current,
        latest: target,
        target,
        plannedCommands,
        message: `Update available: v${current} -> v${target} (homebrew).`,
      };
    }

    for (const cmd of plannedCommands.slice(0, 2)) {
      const res = runCommand(cmd, { env: { ...HOMEBREW_UPGRADE_ENV } });
      if (res.exitCode !== 0) {
        const detail = redact((res.stderr || res.stdout || `exit ${res.exitCode}`).trim()).slice(0, 320);
        const permHint = /permission denied|not writable|eacces|operation not permitted/i.test(detail)
          ? "Homebrew prefix is not writable by this user. Run `brew update && brew upgrade domovikfuture/tap/herald` from the user account that owns Homebrew."
          : undefined;
        return {
          ok: false,
          status: "error",
          method,
          current,
          latest: target,
          target,
          message: `Command failed: ${cmd.join(" ")} (${detail})`,
          ...(permHint ? { hint: permHint } : {}),
        };
      }
    }

    const receiptDir =
      opts.receiptHomeDir ?? (opts.homeDir && existsSync(opts.homeDir) ? opts.homeDir : undefined);
    if (shouldRestart && receiptDir) {
      try {
        writeUpgradePendingReceipt(receiptDir, { fromVersion: current, toVersion: target });
      } catch {
        // Best-effort receipt: never block upgrade completion.
      }
    }

    const reload = reloadServiceAfterUpgrade(
      runCommand,
      execPath,
      method,
      shouldRestart,
      opts.serviceInstalled,
      opts.homeDir,
      redact,
    );
    const reloadSuffix = reload.restarted
      ? " (daemon restarted)"
      : shouldRestart && opts.serviceInstalled === true
        ? " (warning: daemon restart failed)"
        : "";
    return {
      ok: true,
      status: "upgraded",
      method,
      current,
      latest: target,
      target,
      restarted: reload.restarted,
      plannedCommands,
      message: `Upgraded herald via Homebrew: v${current} -> v${target}${reloadSuffix}.`,
      ...(reload.hint ? { hint: reload.hint } : {}),
    };
  }

  // Standalone GitHub Release archive upgrade with SHA-256 verification.
  const asset = resolveReleaseAsset(platform, arch);
  if (!asset) {
    return {
      ok: false,
      status: "error",
      method,
      current,
      latest: target,
      target,
      message: `Unsupported platform for standalone self-upgrade: ${platform}-${arch}.`,
    };
  }

  const baseUrl = `https://github.com/${HERALD_GITHUB_REPO}/releases/download/v${target}`;
  const sumsUrl = `${baseUrl}/SHA256SUMS`;
  const archiveUrl = `${baseUrl}/${asset.archiveName}`;
  const extractCmd =
    asset.archiveKind === "zip"
      ? ["unzip", "-q", "<archive>", "-d", "<extractDir>"]
      : ["tar", "-xzf", "<archive>", "-C", "<extractDir>"];
  const plannedCommands: string[][] = [
    ["fetch", sumsUrl],
    ["fetch", archiveUrl],
    ["verify-sha256", asset.archiveName],
    extractCmd,
  ];
  if (shouldRestart) plannedCommands.push(buildServiceCommand(execPath, "restart", opts.homeDir));

  if (opts.dryRun || opts.checkOnly) {
    return {
      ok: true,
      status: "dry-run",
      method,
      current,
      latest: target,
      target,
      plannedCommands,
      message: `Update available: v${current} -> v${target} (standalone).`,
      hint: buildStandaloneHint(asset.archiveName, target),
    };
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), "herald-upgrade-"));
  try {
    const sumsRes = await fetchFn(sumsUrl);
    if (!sumsRes.ok) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `Failed to download SHA256SUMS (HTTP ${sumsRes.status}).`,
      };
    }
    const sumsText = await sumsRes.text();
    const expectedHash = parseSha256Sums(sumsText, asset.archiveName);
    if (!expectedHash) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `SHA256SUMS does not contain an entry for ${asset.archiveName}.`,
      };
    }

    const archiveRes = await fetchFn(archiveUrl);
    if (!archiveRes.ok) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `Failed to download ${asset.archiveName} (HTTP ${archiveRes.status}).`,
      };
    }
    const archiveBytes = new Uint8Array(await archiveRes.arrayBuffer());
    const actualHash = sha256Bytes(archiveBytes);
    if (actualHash !== expectedHash) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `SHA-256 mismatch for ${asset.archiveName} (expected ${expectedHash}, got ${actualHash}). Refusing to install.`,
      };
    }

    const archivePath = path.join(tempDir, asset.archiveName);
    const extractDir = path.join(tempDir, "extracted");
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBytes);

    const actualExtractCmd =
      asset.archiveKind === "zip"
        ? ["unzip", "-q", archivePath, "-d", extractDir]
        : ["tar", "-xzf", archivePath, "-C", extractDir];
    const ex = runCommand(actualExtractCmd);
    if (ex.exitCode !== 0) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `Failed to extract ${asset.archiveName}: ${redact((ex.stderr || ex.stdout || `exit ${ex.exitCode}`).trim()).slice(0, 240)}`,
      };
    }

    const newRoot = path.join(extractDir, asset.assetDir);
    const newBin = path.join(newRoot, "herald");
    if (!existsSync(newBin)) {
      return {
        ok: false,
        status: "error",
        method,
        current,
        latest: target,
        target,
        message: `Extracted archive is missing ${asset.assetDir}/herald.`,
      };
    }

    const installDir = path.dirname(execPath);
    const binDest = execPath;
    const stagingBin = path.join(installDir, `.herald.upgrade.${process.pid}`);
    cpSync(newBin, stagingBin);
    chmodSync(stagingBin, 0o755);
    renameSync(stagingBin, binDest);

    // Refresh bundled examples/ when present in both archive and install dir.
    const newExamples = path.join(newRoot, "examples");
    const destExamples = path.join(installDir, "examples");
    if (existsSync(newExamples) && readdirSync(newExamples).length > 0) {
      const stagingExamples = path.join(installDir, `.examples.upgrade.${process.pid}`);
      rmSync(stagingExamples, { recursive: true, force: true });
      cpSync(newExamples, stagingExamples, { recursive: true });
      rmSync(destExamples, { recursive: true, force: true });
      renameSync(stagingExamples, destExamples);
    }

    const receiptDir =
      opts.receiptHomeDir ?? (opts.homeDir && existsSync(opts.homeDir) ? opts.homeDir : undefined);
    if (shouldRestart && receiptDir) {
      try {
        writeUpgradePendingReceipt(receiptDir, { fromVersion: current, toVersion: target });
      } catch {
        // Best-effort receipt: never block upgrade completion.
      }
    }

    const reload = reloadServiceAfterUpgrade(
      runCommand,
      execPath,
      method,
      shouldRestart,
      opts.serviceInstalled,
      opts.homeDir,
      redact,
    );
    const reloadSuffix = reload.restarted
      ? " (daemon restarted)"
      : shouldRestart && opts.serviceInstalled === true
        ? " (warning: daemon restart failed)"
        : "";
    return {
      ok: true,
      status: "upgraded",
      method,
      current,
      latest: target,
      target,
      restarted: reload.restarted,
      plannedCommands,
      message: `Upgraded standalone herald: v${current} -> v${target}${reloadSuffix}.`,
      ...(reload.hint ? { hint: reload.hint } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      method,
      current,
      latest: target,
      target,
      message: `Upgrade error: ${redact(errorMessage(err)).slice(0, 240)}`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
