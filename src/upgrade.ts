// Self-upgrade engine for `herald upgrade`.
//
// Detects how Herald was installed (Homebrew formula, standalone GitHub
// Release binary, or source checkout), verifies SHA-256 checksums for
// standalone archives matching `.github/workflows/release.yml` layout
// (`herald-darwin-*.zip`, `herald-linux-*.tar.gz`, `SHA256SUMS`), never invokes
// a shell (`spawnSync` argv-safe), and never mutates a git source checkout.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { detectStandalone } from "./paths";
import { redactSecrets } from "./redact";
import { checkForUpdate, compareSemver } from "./update-check";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";

export const HERALD_GITHUB_REPO = "domovikfuture/antigravity-herald";
export const HERALD_HOMEBREW_FORMULA = "domovikfuture/tap/herald";

export type InstallMethod = "homebrew" | "standalone" | "source";

export interface UpgradeCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type UpgradeCommandRunner = (cmd: string[]) => UpgradeCommandResult;

export interface RunUpgradeOptions {
  currentVersion?: string;
  targetVersion?: string;
  execPath?: string;
  homeDir?: string;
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

function defaultRunCommand(cmd: string[]): UpgradeCommandResult {
  const proc = spawnSync(cmd[0]!, cmd.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return {
    exitCode: proc.status ?? (proc.error ? 127 : 1),
    stdout: typeof proc.stdout === "string" ? proc.stdout : "",
    stderr: typeof proc.stderr === "string" ? proc.stderr : proc.error?.message ?? "",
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
      const res = runCommand(cmd);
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
