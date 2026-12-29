// The command a service manager runs to start the herald daemon (distribution
// spec section 4.1). A source install is `bun run src/cli.ts daemon --home
// <dir>`; a standalone executable needs no runtime and runs itself. Both
// shapes end with `daemon --home <hub home>`, so the launchd plist (and the
// systemd unit) take one ServiceCommand instead of a bun path plus a CLI path.

import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { detectStandalone } from "../paths";

const HOMEBREW_CELLAR_RE = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/([^/]+)$/;

/**
 * Resolves a versioned Homebrew Cellar binary path (e.g.
 * `/opt/homebrew/Cellar/herald/0.9.2/bin/herald`) to its upgrade-safe symlink
 * (`/opt/homebrew/bin/herald`, falling back to `/opt/homebrew/opt/herald/bin/herald`).
 * Non-Cellar paths pass through unchanged.
 */
export function resolveStableExecutablePath(
  execPath: string,
  opts?: { exists?: (p: string) => boolean; realpath?: (p: string) => string },
): string {
  const match = HOMEBREW_CELLAR_RE.exec(execPath);
  if (match === null) return execPath;
  const [, prefix, formula, binName] = match;
  if (prefix === undefined || formula === undefined || binName === undefined) return execPath;
  const exists = opts?.exists ?? existsSync;
  const realpath = opts?.realpath ?? realpathSync;
  const candidates = [
    path.posix.join(prefix, "bin", binName),
    path.posix.join(prefix, "opt", formula, "bin", binName),
  ];
  let execReal: string | null = null;
  try {
    execReal = realpath(execPath);
  } catch {
    execReal = null;
  }
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    if (execReal === null) return candidate;
    try {
      if (realpath(candidate) === execReal) return candidate;
    } catch {
      // Candidate exists but realpath failed (e.g. stubbed fs or race); keep checking.
    }
  }
  return execPath;
}

/** True when a path pins a versioned Homebrew Cellar binary (`.../Cellar/<formula>/<ver>/bin/<bin>`). */
export function isStaleCellarPath(programPath: string): boolean {
  return HOMEBREW_CELLAR_RE.test(programPath);
}

export interface ServiceCommand {
  /** Executable the service manager starts: the Bun runtime or the `herald` binary. */
  program: string;
  /** Its arguments; always ends with `daemon --home <hub home dir>`. */
  args: string[];
}

export interface ServiceCommandInput {
  /** Bun executable of a source install. */
  bunPath: string;
  /** Absolute path of `src/cli.ts` in a source install. */
  cliPath: string;
  /** Hub home directory passed as `--home`. */
  hubHomeDir: string;
  /** The executable running the CLI; defaults to `process.execPath`. */
  execPath?: string | undefined;
}

/**
 * The service-manager name of a profile: keeps [A-Za-z0-9.-] and replaces
 * everything else with `-` (so `_`, `/`, spaces and non-ASCII collapse); may
 * be empty for a profile without a single kept character. The launchd label
 * and the systemd unit name share this rule.
 */
export function sanitizeServiceProfile(profile: string): string {
  return profile.replace(/[^A-Za-z0-9.-]/g, "-");
}

export type ServiceStateName = "not-installed" | "stopped" | "running" | "loaded-not-running";

/**
 * The one service state `herald service status` and `herald doctor` report,
 * from the three facts every init system provides: the unit is on disk
 * (`installed`; null = unknown), the manager has it (`loaded`) and it has a
 * live process (`running`).
 */
export function serviceStateName(state: { installed: boolean | null; loaded: boolean; running: boolean }): ServiceStateName {
  if (state.installed === false) return "not-installed";
  if (!state.loaded) return "stopped";
  return state.running ? "running" : "loaded-not-running";
}

/** Source install: `<stableBunPath> run <cliPath> daemon --home <hubHomeDir>`. */
export function sourceServiceCommand(bunPath: string, cliPath: string, hubHomeDir: string): ServiceCommand {
  return { program: resolveStableExecutablePath(bunPath), args: ["run", cliPath, "daemon", "--home", hubHomeDir] };
}

/** Standalone executable: `<stableExecPath> daemon --home <hubHomeDir>`. */
export function standaloneServiceCommand(execPath: string, hubHomeDir: string): ServiceCommand {
  return { program: resolveStableExecutablePath(execPath), args: ["daemon", "--home", hubHomeDir] };
}

/**
 * The command for the install that is running: the standalone shape when
 * `execPath` (default `process.execPath`) is the `herald` binary — `bunPath`
 * and `cliPath` are then unused — and the source shape when it is Bun.
 */
export function serviceCommandFor(input: ServiceCommandInput): ServiceCommand {
  const execPath = input.execPath ?? process.execPath;
  return detectStandalone(execPath)
    ? standaloneServiceCommand(execPath, input.hubHomeDir)
    : sourceServiceCommand(input.bunPath, input.cliPath, input.hubHomeDir);
}
