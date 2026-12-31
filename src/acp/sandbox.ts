// Optional OS-level process sandbox for ACP worker children (defense in depth
// on top of ACP permission guardrails):
// - macOS: `/usr/bin/sandbox-exec` (Seatbelt SBPL profile)
// - Linux: `bwrap` (bubblewrap mount namespace)
//
// When enabled (`guardrails.sandbox = "os"`):
// - Reads from sensitive credential locations (`~/.ssh`, `~/.aws`, `~/.gnupg`,
//   `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.netrc`, and hub `.env` /
//   `daemon.token`) are denied at the OS layer.
// - Writes are restricted to the task workspace, explicit extra write paths
//   (e.g. `.worktrees` / `.git`), standard agent runtime dirs, `/dev/*`, and
//   temp directories (unless disabled for isolated testing).

import { existsSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SandboxMode } from "../config";

export interface OsSandboxConfig {
  mode: SandboxMode;
  workspaceRoot: string;
  extraWritePaths?: string[];
  denyReadPaths?: string[];
  denyReadFiles?: string[];
  homeDir?: string;
  userHome?: string;
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
  bwrapPath?: string;
  /** Default true: allow writes to /tmp and os.tmpdir() for compilers/tests. */
  allowTempDirs?: boolean;
  /** Default true: allow writes to ~/.gemini, ~/.cache, ~/.npm, ~/.bun when present. */
  includeDefaultRuntimeDirs?: boolean;
}

export interface OsSandboxResult {
  command: string[];
  applied: boolean;
  backend: "sandbox-exec" | "bwrap" | "none";
  warning?: string;
}

/** Escapes a string for use inside a Seatbelt SBPL double-quoted literal. */
export function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function uniqueResolvedPaths(paths: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const trimmed = p.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    add(trimmed);
    try {
      const real = realpathSync(trimmed);
      add(real);
    } catch {
      // Path may not exist yet; keep the raw form.
    }
  }
  return out;
}

/** Default credential directories & hub secret files blocked from worker reads. */
export function defaultSensitiveReadDenyPaths(
  userHome: string,
  hubHome?: string,
): { dirs: string[]; files: string[] } {
  const dirs = [
    path.join(userHome, ".ssh"),
    path.join(userHome, ".aws"),
    path.join(userHome, ".gnupg"),
    path.join(userHome, ".kube"),
    path.join(userHome, ".docker"),
    path.join(userHome, ".config", "gcloud"),
  ];
  const files = [path.join(userHome, ".netrc")];
  if (hubHome !== undefined && hubHome.trim().length > 0) {
    files.push(path.join(hubHome, ".env"));
    files.push(path.join(hubHome, "daemon.token"));
  }
  return { dirs, files };
}

/** Generates a macOS Seatbelt SBPL profile restricting writes and sensitive reads. */
export function buildSeatbeltProfile(opts: {
  writePaths: string[];
  denyReadPaths: string[];
  denyReadFiles?: string[];
  allowTempDirs?: boolean;
}): string {
  const lines: string[] = ["(version 1)", "(allow default)"];

  const denyDirs = uniqueResolvedPaths(opts.denyReadPaths);
  const denyFiles = uniqueResolvedPaths(opts.denyReadFiles ?? []);
  for (const dir of denyDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(dir)}"))`);
  }
  for (const file of denyFiles) {
    lines.push(`(deny file-read* (literal "${escapeSbplString(file)}"))`);
  }

  lines.push("(deny file-write*)");
  lines.push('(allow file-write* (literal "/dev/null"))');
  lines.push('(allow file-write* (literal "/dev/tty"))');
  lines.push('(allow file-write* (literal "/dev/ptmx"))');
  lines.push('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');
  lines.push('(allow file-write* (subpath "/dev/fd"))');

  if (opts.allowTempDirs !== false) {
    const tempDirs = uniqueResolvedPaths([
      "/tmp",
      "/private/tmp",
      "/var/folders",
      "/private/var/folders",
      os.tmpdir(),
    ]);
    for (const dir of tempDirs) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
    }
  }

  const writable = uniqueResolvedPaths(opts.writePaths);
  for (const dir of writable) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
  }

  return lines.join("\n");
}

function isInsideOrEqual(target: string, parent: string): boolean {
  const rel = path.relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Builds bubblewrap (`bwrap`) CLI arguments isolating writes and masking sensitive dirs. */
export function buildBwrapArgs(
  command: string[],
  opts: {
    writePaths: string[];
    denyReadPaths: string[];
    userHome: string;
    allowTempDirs?: boolean;
  },
): string[] {
  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  if (opts.allowTempDirs !== false) {
    args.push("--tmpfs", "/tmp");
  }

  const bound = uniqueResolvedPaths(opts.writePaths).filter((p) => existsSync(p));
  for (const p of bound) {
    args.push("--bind", p, p);
  }

  const denyDirs = uniqueResolvedPaths(opts.denyReadPaths).filter((p) => existsSync(p));
  for (const p of denyDirs) {
    if (!isInsideOrEqual(p, opts.userHome)) continue;
    if (bound.some((w) => isInsideOrEqual(p, w))) continue;
    args.push("--tmpfs", p);
  }

  args.push("--", ...command);
  return args;
}

export interface OsSandboxAvailability {
  available: boolean;
  backend: "sandbox-exec" | "bwrap" | "none";
  detail: string;
}

/** Detects whether an OS-level sandbox binary is available for the target platform. */
export function detectOsSandboxBackend(opts?: {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
  bwrapPath?: string;
  whichFn?: (bin: string) => string | null;
}): OsSandboxAvailability {
  const platform = opts?.platform ?? process.platform;
  if (platform === "darwin") {
    const sandboxExec = opts?.sandboxExecPath ?? "/usr/bin/sandbox-exec";
    if (existsSync(sandboxExec)) {
      return { available: true, backend: "sandbox-exec", detail: sandboxExec };
    }
    return { available: false, backend: "none", detail: `${sandboxExec} not found` };
  }
  if (platform === "linux") {
    if (opts?.bwrapPath !== undefined && existsSync(opts.bwrapPath)) {
      return { available: true, backend: "bwrap", detail: opts.bwrapPath };
    }
    const resolve = opts?.whichFn ?? ((bin: string) => Bun.which(bin));
    const bwrap = resolve("bwrap");
    if (bwrap && existsSync(bwrap)) {
      return { available: true, backend: "bwrap", detail: bwrap };
    }
    return { available: false, backend: "none", detail: "bwrap (bubblewrap) not found in PATH" };
  }
  return { available: false, backend: "none", detail: `unsupported platform ${platform}` };
}

/**
 * Wraps `command` with the platform OS-level sandbox when `cfg.mode === "os"`.
 * Gracefully falls back (with a redacted-safe warning) when the platform lacks
 * `sandbox-exec` / `bwrap`.
 */
export function wrapCommandWithOsSandbox(
  command: string[],
  cfg: OsSandboxConfig,
): OsSandboxResult {
  if (cfg.mode !== "os") {
    return { command, applied: false, backend: "none" };
  }

  const platform = cfg.platform ?? process.platform;
  const userHome = cfg.userHome ?? os.homedir();
  const runtimeDirs =
    cfg.includeDefaultRuntimeDirs === false
      ? []
      : [
          path.join(userHome, ".gemini"),
          path.join(userHome, ".cache"),
          path.join(userHome, ".npm"),
          path.join(userHome, ".bun"),
        ].filter((dir) => existsSync(dir));

  const writePaths = [cfg.workspaceRoot, ...(cfg.extraWritePaths ?? []), ...runtimeDirs].filter(
    (p) => p.trim().length > 0,
  );
  const defaults = defaultSensitiveReadDenyPaths(userHome, cfg.homeDir);
  const denyReadPaths = [...defaults.dirs, ...(cfg.denyReadPaths ?? [])];
  const denyReadFiles = [...defaults.files, ...(cfg.denyReadFiles ?? [])];

  if (platform === "darwin") {
    const sandboxExec = cfg.sandboxExecPath ?? "/usr/bin/sandbox-exec";
    if (!existsSync(sandboxExec)) {
      return {
        command,
        applied: false,
        backend: "none",
        warning: `OS sandbox requested (guardrails.sandbox: "os") but ${sandboxExec} was not found; running with ACP guardrails only.`,
      };
    }
    const profile = buildSeatbeltProfile({
      writePaths,
      denyReadPaths,
      denyReadFiles,
      allowTempDirs: cfg.allowTempDirs,
    });
    return {
      command: [sandboxExec, "-p", profile, ...command],
      applied: true,
      backend: "sandbox-exec",
    };
  }

  if (platform === "linux") {
    const bwrap = cfg.bwrapPath !== undefined ? cfg.bwrapPath : Bun.which("bwrap");
    if (!bwrap || !existsSync(bwrap)) {
      return {
        command,
        applied: false,
        backend: "none",
        warning:
          'OS sandbox requested (guardrails.sandbox: "os") but bubblewrap (`bwrap`) was not found on PATH; running with ACP guardrails only.',
      };
    }
    const args = buildBwrapArgs(command, {
      writePaths,
      denyReadPaths,
      userHome,
      allowTempDirs: cfg.allowTempDirs,
    });
    return {
      command: [bwrap, ...args],
      applied: true,
      backend: "bwrap",
    };
  }

  return {
    command,
    applied: false,
    backend: "none",
    warning: `OS sandbox is not supported on platform "${platform}"; running with ACP guardrails only.`,
  };
}
