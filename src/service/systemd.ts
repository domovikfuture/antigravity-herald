// Linux systemd user unit management (distribution spec section 4.4): a pure
// unit renderer plus thin, injectable systemctl wrappers, mirroring
// src/service/launchd.ts so `herald service` offers the same verbs on Linux.
//
// Security guarantees:
// - The rendered unit contains ZERO secrets: daemon.token and .env are never
//   read here; the daemon loads them itself from the --home dir at runtime.
// - Units are written 0600 into the user's systemd unit dir (0700).
// - Every systemctl byte that leaves this module goes through the redacting
//   runner the CLI wraps around it (createRedactingSystemctlRunner).

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildSafeAcpEnv } from "../acp/env";
import { redactSecrets } from "../redact";
import { errorMessage } from "../util";
import {
  sanitizeServiceProfile,
  serviceStateName,
  sourceServiceCommand,
  type ServiceCommand,
  type ServiceStateName,
} from "./command";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SystemdUnitOptions {
  /** OS home directory (holds .config/systemd/user unless XDG_CONFIG_HOME is set). */
  osHomeDir: string;
  /** Hub home directory (~/.herald or $HERALD_HOME); passed as --home. */
  hubHomeDir: string;
  profile: string;
  /** Bin dir of the newest Node >= 24, or null when none was found. */
  nodeBinDir: string | null;
  /** Extra PATH directories appended after the sane default PATH. */
  extraEnvPaths?: string[];
  /** The exact daemon invocation; when given it wins over `bunPath` + `cliScriptPath`. */
  command?: ServiceCommand;
  /** Bun executable used to run the CLI (source install). */
  bunPath?: string;
  /** Absolute path of the CLI script (src/cli.ts) (source install). */
  cliScriptPath?: string;
  /** Where `XDG_CONFIG_HOME` is read from; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface SystemctlResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Receives systemctl arguments WITHOUT the leading `--user`; the default runner adds it. */
export type SystemctlRunner = (args: string[]) => Promise<SystemctlResult>;

export type SystemctlServiceAction = "start" | "stop" | "restart";

export interface SystemctlActionStatus extends SystemctlResult {
  /** The systemctl verb that produced code/stdout/stderr. */
  method: SystemctlServiceAction;
  /** Mirrors the launchd `loaded` flag: the unit's non-inactive state AFTER the action. */
  loaded: boolean;
}

/** The four service states, shared with the systemd module. */
export type { ServiceStateName };

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Sane default PATH appended after the program dir and the resolved Node-24 bin dir. */
const DEFAULT_PATH_SEGMENTS = ["/usr/local/bin", "/usr/bin", "/bin"];

/**
 * systemd user unit name for a profile: `herald-<sanitized>.service` where
 * sanitized keeps [A-Za-z0-9.-] and replaces everything else with `-` (the
 * launchd rule). Throws when the sanitized result is empty.
 */
export function systemdUnitName(profile: string): string {
  const sanitized = sanitizeServiceProfile(profile);
  if (sanitized.length === 0) {
    throw new Error("Cannot derive a systemd unit name from an empty profile name");
  }
  return `herald-${sanitized}.service`;
}

/**
 * The user's systemd unit directory: `$XDG_CONFIG_HOME/systemd/user` when that
 * variable is a non-empty absolute path (the XDG rule), else `<osHomeDir>/.config/systemd/user`.
 */
export function systemdUserDir(osHomeDir: string, env: Record<string, string | undefined> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim() ?? "";
  const configHome = xdg.length > 0 && path.isAbsolute(xdg) ? xdg : path.join(osHomeDir, ".config");
  return path.join(configHome, "systemd", "user");
}

/** Absolute unit file path: `<unit dir>/herald-<profile>.service`. */
export function systemdUnitPath(
  osHomeDir: string,
  profile: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(systemdUserDir(osHomeDir, env), systemdUnitName(profile));
}

/** The daemon invocation the unit runs: `opts.command`, else the source-install pair. */
function unitCommand(opts: SystemdUnitOptions): ServiceCommand {
  if (opts.command !== undefined) return opts.command;
  if (opts.bunPath === undefined || opts.cliScriptPath === undefined) {
    throw new Error("renderSystemdUnit needs either `command` or `bunPath` + `cliScriptPath`");
  }
  return sourceServiceCommand(opts.bunPath, opts.cliScriptPath, opts.hubHomeDir);
}

/** Drops duplicates, keeping the first occurrence. */
function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

/** C-style escapes systemd applies to every unit-file string value. */
function escapeUnitString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/[\r\n]+/g, " ");
}

/**
 * One `ExecStart=` token under systemd.service(5) "Command lines" rules: `%`
 * is the specifier prefix (`%%`) and `$` starts a variable reference (`$$`)
 * everywhere; a token with whitespace or a shell meta character is wrapped in
 * double quotes, where `\`, `"` and `` ` `` are backslash-escaped.
 */
function execToken(token: string): string {
  // A function replacement: "$$" in a replacement string would insert one "$".
  const escaped = token.replace(/%/g, "%%").replace(/\$/g, () => "$$");
  if (token.length === 0 || /[\s"'\\`;#|<>&]/.test(token)) {
    const inner = escaped.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/`/g, "\\`");
    return `"${inner}"`;
  }
  return escaped;
}

/**
 * Renders the systemd user unit. Pure and synchronous: the caller resolves the
 * Node >= 24 bin dir (see resolveNode24BinDir) and passes it in. The output
 * never contains tokens or secrets.
 *
 * `ExecStart` is `opts.command` when given, else `<bun> run <cli.ts> daemon
 * --home <hub home>` from `bunPath` + `cliScriptPath` — the same shapes as the
 * launchd plist. `Environment=PATH` starts with the directory of the program
 * (bun's dir, or the standalone binary's) so the daemon finds it again, then
 * the Node >= 24 bin dir, `/usr/local/bin:/usr/bin:/bin` and `extraEnvPaths`.
 */
export function renderSystemdUnit(opts: SystemdUnitOptions): string {
  const command = unitCommand(opts);
  const pathValue = dedupe([
    path.dirname(command.program),
    ...(opts.nodeBinDir !== null ? [opts.nodeBinDir] : []),
    ...DEFAULT_PATH_SEGMENTS,
    ...(opts.extraEnvPaths ?? []),
  ]).join(":");
  const execStart = [command.program, ...command.args].map(execToken).join(" ");

  return [
    "[Unit]",
    `Description=herald daemon (profile: ${escapeUnitString(opts.profile)})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${execStart}`,
    `Environment=PATH=${pathValue}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Writes the rendered unit (0600) into `<unit dir>` (0700) and returns its path. */
export function writeSystemdUnit(opts: SystemdUnitOptions): { unit: string; unitPath: string } {
  const unitDir = systemdUserDir(opts.osHomeDir, opts.env);
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  const unit = systemdUnitName(opts.profile);
  const unitPath = path.join(unitDir, unit);
  writeFileSync(unitPath, renderSystemdUnit(opts), { mode: 0o600 });
  // mode only applies at creation: tighten a pre-existing loose unit too.
  chmodSync(unitPath, 0o600);
  return { unit, unitPath };
}

// ---------------------------------------------------------------------------
// systemctl wrappers
// ---------------------------------------------------------------------------

/**
 * Runner decorator: every stdout/stderr byte and error text that leaves
 * systemctl goes through secret redaction, like every other external-process
 * output in the codebase. Thrown error texts (install) are built from the
 * redacted stderr, so they are covered too.
 */
export function createRedactingSystemctlRunner(
  secretValues: string[],
  inner: SystemctlRunner = defaultSystemctlRunner,
): SystemctlRunner {
  return async (args) => {
    const result = await inner(args);
    return {
      code: result.code,
      stdout: redactSecrets(result.stdout, secretValues),
      stderr: redactSecrets(result.stderr, secretValues),
    };
  };
}

/** Default runner: spawns `systemctl --user <args>` and never throws; spawn
 * failures surface as a non-zero result with the error text on stderr. */
export const defaultSystemctlRunner: SystemctlRunner = async (args) => {
  try {
    const proc = Bun.spawn(["systemctl", "--user", ...args], {
      // Same sanitized environment as every other child process: hub secret
      // keys stripped, PATH prefixed with the resolved Node >= 24 bin dir.
      env: buildSafeAcpEnv(),
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    return { code, stdout, stderr };
  } catch (err) {
    return { code: 127, stdout: "", stderr: errorMessage(err) };
  }
};

function failureDetail(result: SystemctlResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
}

// ---------------------------------------------------------------------------
// install / uninstall
// ---------------------------------------------------------------------------

export interface InstallSystemdResult {
  unit: string;
  unitPath: string;
  /** The `is-active` probe made before the unit was rewritten. */
  isActive: SystemctlResult;
  daemonReload: SystemctlResult;
  enable: SystemctlResult;
  /** Present (whatever its code) when the unit was active before: the running daemon is restarted onto the new unit. */
  restart: SystemctlResult | null;
}

/**
 * Installs the systemd user unit:
 * - probe `is-active <unit>` (a running daemon is restarted onto the new unit),
 * - write the unit (0600) into `<unit dir>` (0700),
 * - `systemctl --user daemon-reload` (throws with stderr on failure),
 * - `systemctl --user enable --now <unit>` (throws with stderr on failure),
 * - `systemctl --user restart <unit>` when the unit was active before.
 */
export async function installSystemdService(
  opts: SystemdUnitOptions & { runSystemctl?: SystemctlRunner },
): Promise<InstallSystemdResult> {
  const run = opts.runSystemctl ?? defaultSystemctlRunner;
  const unit = systemdUnitName(opts.profile);
  const isActive = await run(["is-active", unit]);
  const { unitPath } = writeSystemdUnit(opts);

  const daemonReload = await run(["daemon-reload"]);
  if (daemonReload.code !== 0) {
    throw new Error(`systemctl --user daemon-reload failed: ${failureDetail(daemonReload)}`);
  }
  const enable = await run(["enable", "--now", unit]);
  if (enable.code !== 0) {
    throw new Error(`systemctl --user enable failed for ${unit}: ${failureDetail(enable)}`);
  }
  const restart = isActive.code === 0 ? await run(["restart", unit]) : null;
  return { unit, unitPath, isActive, daemonReload, enable, restart };
}

export interface UninstallSystemdResult {
  unit: string;
  unitPath: string;
  disable: SystemctlResult;
  /** True iff the unit file existed and was removed. */
  removed: boolean;
  daemonReload: SystemctlResult;
}

/**
 * Uninstalls the systemd user unit: `disable --now` (errors tolerated, a
 * never-enabled unit is not an error), unlink the file (ENOENT ignored), then
 * `daemon-reload` so the manager forgets it.
 */
export async function uninstallSystemdService(opts: {
  osHomeDir: string;
  profile: string;
  env?: Record<string, string | undefined>;
  runSystemctl?: SystemctlRunner;
}): Promise<UninstallSystemdResult> {
  const run = opts.runSystemctl ?? defaultSystemctlRunner;
  const unit = systemdUnitName(opts.profile);
  const unitPath = systemdUnitPath(opts.osHomeDir, opts.profile, opts.env);

  const disable = await run(["disable", "--now", unit]);
  let removed = false;
  try {
    rmSync(unitPath, { force: false });
    removed = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const daemonReload = await run(["daemon-reload"]);
  return { unit, unitPath, disable, removed, daemonReload };
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

/**
 * Runs `systemctl --user <action> <unit>`. `loaded` mirrors the launchd flag
 * (the unit's state AFTER the action): a successful start/restart leaves it
 * loaded, a successful stop not; a failed action reports the opposite.
 */
export async function systemctlServiceAction(
  action: SystemctlServiceAction,
  opts: { profile: string; runSystemctl?: SystemctlRunner },
): Promise<SystemctlActionStatus> {
  const run = opts.runSystemctl ?? defaultSystemctlRunner;
  const result = await run([action, systemdUnitName(opts.profile)]);
  return {
    ...result,
    method: action,
    loaded: action === "stop" ? result.code !== 0 : result.code === 0,
  };
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

export interface SystemdServiceState {
  /** not-installed | stopped | running | loaded-not-running (same four as launchd). */
  state: ServiceStateName;
  /** null when osHomeDir was not given (unknown), otherwise unit file existence. */
  installed: boolean | null;
  /** Mirrors launchd: the unit is in a non-inactive state (active, activating, failed, …). */
  loaded: boolean;
  /** true iff `is-active` exited 0 (the unit is active). */
  running: boolean;
  /** MainPID of the active unit; null when not running or when it is 0. */
  pid: number | null;
  /** `is-enabled` exited 0: the user manager starts the unit at login. */
  enabled: boolean;
  /** The word `is-active` printed (`active`, `inactive`, `failed`, `activating`, `unknown`). */
  activeState: string;
  unit: string;
  /** null when osHomeDir was not given. */
  unitPath: string | null;
  isEnabled: SystemctlResult;
  isActive: SystemctlResult;
}

/**
 * Snapshot of the systemd user unit for `herald service status` and `herald
 * doctor`: `is-enabled <unit>`, `is-active <unit>` and — only when active —
 * `show -p MainPID --value <unit>`, through `run` (`opts.runSystemctl ??
 * defaultSystemctlRunner`) so callers keep their redacting runner in the loop.
 *
 * `loaded` is true for every active state other than `inactive`/`unknown`, so
 * a crash-looping or failed unit (`failed`, `activating`) reports
 * `loaded-not-running` exactly like a loaded-but-exited launchd agent, while
 * a stopped unit — enabled or not — reports `stopped`.
 */
export async function readSystemdServiceState(opts: {
  profile: string;
  osHomeDir?: string;
  env?: Record<string, string | undefined>;
  runSystemctl?: SystemctlRunner;
}): Promise<SystemdServiceState> {
  const run = opts.runSystemctl ?? defaultSystemctlRunner;
  const unit = systemdUnitName(opts.profile);
  const isEnabled = await run(["is-enabled", unit]);
  const isActive = await run(["is-active", unit]);
  const running = isActive.code === 0;
  const activeState = isActive.stdout.trim() || (running ? "active" : "unknown");
  const loaded = running || (activeState !== "inactive" && activeState !== "unknown");

  let pid: number | null = null;
  if (running) {
    const show = await run(["show", "-p", "MainPID", "--value", unit]);
    const match = /^(\d+)\s*$/.exec(show.stdout.trim());
    if (match !== null && Number.parseInt(match[1], 10) !== 0) pid = Number.parseInt(match[1], 10);
  }

  const installed = opts.osHomeDir !== undefined ? existsSync(systemdUnitPath(opts.osHomeDir, opts.profile, opts.env)) : null;
  return {
    state: serviceStateName({ installed, loaded, running }),
    installed,
    loaded,
    running,
    pid,
    enabled: isEnabled.code === 0,
    activeState,
    unit,
    unitPath: opts.osHomeDir !== undefined ? systemdUnitPath(opts.osHomeDir, opts.profile, opts.env) : null,
    isEnabled,
    isActive,
  };
}
