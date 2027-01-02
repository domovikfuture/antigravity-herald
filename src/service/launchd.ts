// macOS launchd user-agent management (spec section 5.7): a pure plist
// renderer plus thin, injectable launchctl wrappers so the daemon can run as
// a login service (`herald service install`).
//
// Security guarantees:
// - The rendered plist contains ZERO secrets: daemon.token and .env are never
//   read here; the daemon loads them itself from HERALD_HOME at runtime.
// - Plists are written 0600 into the OS user's LaunchAgents dir (0700).

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildSafeAcpEnv } from "../acp/env";
import { redactSecrets } from "../redact";
import { errorMessage } from "../util";
import { sanitizeServiceProfile, sourceServiceCommand, type ServiceCommand } from "./command";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface LaunchdPlistBaseOptions {
  /** OS home directory (holds Library/LaunchAgents). */
  osHomeDir: string;
  /** Hub home directory (~/.herald or $HERALD_HOME); passed as --home. */
  hubHomeDir: string;
  profile: string;
  /** Bin dir of the newest Node >= 24, or null when none was found. */
  nodeBinDir: string | null;
  /** Extra PATH directories appended after the sane default PATH. */
  extraEnvPaths?: string[];
}

/**
 * Inputs for rendering the launchd plist (all caller-resolved, stays pure/sync).
 * `ProgramArguments` is either an explicit `command` (a standalone executable
 * runs itself, see `serviceCommandFor`) or the source-install pair
 * `bunPath` + `cliScriptPath`, both required when `command` is absent.
 */
export interface LaunchdPlistOptions extends LaunchdPlistBaseOptions {
  /** The exact daemon invocation; when given it wins over `bunPath` + `cliScriptPath`. */
  command?: ServiceCommand;
  /** Bun executable used to run the CLI (source install). */
  bunPath?: string;
  /** Absolute path of the CLI script (src/cli.ts) (source install). */
  cliScriptPath?: string;
  /** Optional launchd AssociatedBundleIdentifiers (set when using Herald.app launcher). */
  associatedBundleIdentifier?: string;
  /** Optional launchd ProcessType; defaults to "Background" when omitted. */
  processType?: "Background" | "Interactive" | "Standard";
}

export interface LaunchctlResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type LaunchctlRunner = (args: string[]) => Promise<LaunchctlResult>;

/** The launchctl invocation that produced a `LaunchctlActionStatus`. */
export type LaunchctlMethod = "print" | "bootout" | "bootstrap" | "kickstart" | "kickstart-k";

export interface LaunchctlActionStatus extends LaunchctlResult {
  /** Present for every action: true iff the service is loaded in launchd AFTER the action. */
  loaded?: boolean;
  /** `status` only, when `osHomeDir` was given: plist file exists on disk. */
  installed?: boolean;
  /** The launchctl invocation that produced code/stdout/stderr ("print" when no action was needed). */
  method?: LaunchctlMethod;
}

export type LaunchctlServiceAction = "status" | "start" | "stop" | "restart";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Sane default PATH appended after the resolved Node-24 bin dir. */
const DEFAULT_PATH_SEGMENTS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/** Escapes the five XML-special characters for plist string values. */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Unescapes the five XML entities produced by `escapeXml`. */
function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Extracts `<string>` entries from a launchd plist's `ProgramArguments` array. */
export function parseLaunchdProgramArguments(xml: string): string[] {
  const match = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
  if (match === null || match[1] === undefined) return [];
  const out: string[] = [];
  const itemRe = /<string>([\s\S]*?)<\/string>/gi;
  let item: RegExpExecArray | null;
  while ((item = itemRe.exec(match[1])) !== null) {
    out.push(unescapeXml(item[1] ?? ""));
  }
  return out;
}

/**
 * launchd label for a profile: `com.herald.<sanitized>` where sanitized keeps
 * [A-Za-z0-9.-] and replaces everything else with `-`. Throws when the
 * sanitized result is empty.
 */
export function launchdLabel(profile: string): string {
  const sanitized = sanitizeServiceProfile(profile);
  if (sanitized.length === 0) {
    throw new Error(`Cannot derive a launchd label from an empty profile name`);
  }
  return `com.herald.${sanitized}`;
}

/** Absolute plist path under the OS home's LaunchAgents dir. */
export function launchAgentPath(homeDir: string, profile: string): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${launchdLabel(profile)}.plist`);
}

/** The daemon invocation the plist runs: `opts.command`, else the source-install pair. */
function plistCommand(opts: LaunchdPlistOptions): ServiceCommand {
  if (opts.command !== undefined) return opts.command;
  if (opts.bunPath === undefined || opts.cliScriptPath === undefined) {
    throw new Error("renderLaunchdPlist needs either `command` or `bunPath` + `cliScriptPath`");
  }
  return sourceServiceCommand(opts.bunPath, opts.cliScriptPath, opts.hubHomeDir);
}

/**
 * Renders the launchd plist XML. Pure and synchronous: the caller resolves
 * the Node >= 24 bin dir (see resolveNode24BinDir) and passes it in. The
 * output never contains tokens or secrets.
 *
 * `ProgramArguments` is `opts.command` when given, else `<bun> run <cli.ts>
 * daemon --home <hub home>` from `bunPath` + `cliScriptPath` — the source
 * shape, byte for byte what earlier versions rendered.
 */
export function renderLaunchdPlist(opts: LaunchdPlistOptions): string {
  const label = launchdLabel(opts.profile);
  const pathValue = [...new Set([
    ...(opts.nodeBinDir !== null ? [opts.nodeBinDir] : []),
    ...DEFAULT_PATH_SEGMENTS,
    ...(opts.extraEnvPaths ?? []),
  ].filter((segment) => segment.length > 0))].join(":");
  const command = plistCommand(opts);
  const argv = [command.program, ...command.args];

  const strings: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...argv.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    `  </array>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXml(opts.hubHomeDir)}</string>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>HERALD_HOME</key>`,
    `    <string>${escapeXml(opts.hubHomeDir)}</string>`,
    `    <key>PATH</key>`,
    `    <string>${escapeXml(pathValue)}</string>`,
    `  </dict>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    ...(opts.associatedBundleIdentifier !== undefined && opts.associatedBundleIdentifier.length > 0
      ? [
          `  <key>AssociatedBundleIdentifiers</key>`,
          `  <string>${escapeXml(opts.associatedBundleIdentifier)}</string>`,
        ]
      : []),
    `  <key>ProcessType</key>`,
    `  <string>${escapeXml(opts.processType ?? "Background")}</string>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXml(path.join(opts.hubHomeDir, "logs", "daemon.log"))}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXml(path.join(opts.hubHomeDir, "logs", "daemon.err.log"))}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ];
  return strings.join("\n");
}

// ---------------------------------------------------------------------------
// launchctl wrappers
// ---------------------------------------------------------------------------

/** The current uid; launchd gui-domain targets need it. Throws when unavailable. */
function requireUid(): number {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (typeof uid !== "number") {
    throw new Error(
      "Cannot determine the current uid (process.getuid unavailable); launchd service management requires a real user context",
    );
  }
  return uid;
}

/**
 * Runner decorator: every stdout/stderr byte and error text that leaves
 * launchctl goes through secret redaction, like every other external-process
 * output in the codebase. Thrown error texts (install/uninstall) are built
 * from the redacted stderr, so they are covered too.
 */
export function createRedactingLaunchctlRunner(
  secretValues: string[],
  inner: LaunchctlRunner = defaultLaunchctlRunner,
): LaunchctlRunner {
  return async (args) => {
    const result = await inner(args);
    return {
      code: result.code,
      stdout: redactSecrets(result.stdout, secretValues),
      stderr: redactSecrets(result.stderr, secretValues),
    };
  };
}

/** Default runner: spawns `launchctl <args>` and never throws; spawn failures
 * surface as a non-zero result with the error text on stderr.
 */
export const defaultLaunchctlRunner: LaunchctlRunner = async (args) => {
  try {
    const proc = Bun.spawn(["launchctl", ...args], {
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

export interface InstallLaunchdResult {
  label: string;
  uid: number;
  plistPath: string;
  /** Present (whatever its code) when an existing plist was booted out first. */
  bootout: LaunchctlResult | null;
  bootstrap: LaunchctlResult;
}

const BOOTOUT_POLL_ATTEMPTS = 20;
const BOOTOUT_POLL_INTERVAL_MS = 100;
export const DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000] as const;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Permanent bootstrap errors that must fail immediately without retrying. */
const PERMANENT_BOOTSTRAP_ERROR_RE =
  /no such file|permission denied|operation not permitted|invalid property list|property list\s+(?:is\s+)?invalid|plist.*(?:invalid|malformed|syntax|corrupt)|malformed|cannot parse|parse error|syntax error|invalid argument|domain does not support|unrecognized target|try re-running the command as root/i;

/** Transient bootstrap error messages seen while launchd finishes unloading a booted-out job. */
const TRANSIENT_BOOTSTRAP_ERROR_RE =
  /Bootstrap failed:\s*(?:5|37)\b|Input\/output error|Operation already in progress|still unloading/i;

/**
 * True when `launchctl bootstrap` failed with a transient bootout-race error
 * (e.g. exit code 5 `Input/output error` while launchd is still tearing down
 * the previous job). Permanent errors (missing plist, invalid plist syntax,
 * permission denied) always return false.
 */
export function isTransientBootstrapError(result: LaunchctlResult): boolean {
  if (result.code === 0) return false;
  const output = `${result.stderr}\n${result.stdout}`;
  if (PERMANENT_BOOTSTRAP_ERROR_RE.test(output)) return false;
  return result.code === 5 || result.code === 37 || TRANSIENT_BOOTSTRAP_ERROR_RE.test(output);
}

/** Runs `launchctl bootstrap gui/<uid> <plistPath>` with backoff retries on transient bootout races. */
async function bootstrapWithRetry(
  run: LaunchctlRunner,
  uid: number,
  plistPath: string,
  sleep: (ms: number) => Promise<void>,
  retryDelaysMs: readonly number[] = DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS,
): Promise<LaunchctlResult> {
  let bootstrap = await run(["bootstrap", `gui/${uid}`, plistPath]);
  for (const delayMs of retryDelaysMs) {
    if (bootstrap.code === 0 || !isTransientBootstrapError(bootstrap)) break;
    await sleep(delayMs);
    bootstrap = await run(["bootstrap", `gui/${uid}`, plistPath]);
  }
  return bootstrap;
}

/**
 * Installs the launchd user agent:
 * - mkdir -p `<osHome>/Library/LaunchAgents` (0700),
 * - bootout the old service when a plist already exists (errors ignored) and
 *   poll `launchctl print` until it is unloaded,
 * - write the plist (0600),
 * - `launchctl bootstrap gui/<uid> <plistPath>` with backoff retries on
 *   transient `Bootstrap failed: 5: Input/output error`; throws with stderr on
 *   failure.
 */
export async function installLaunchdService(
  opts: LaunchdPlistOptions & {
    runLaunchctl?: LaunchctlRunner;
    sleep?: (ms: number) => Promise<void>;
    bootstrapRetryDelaysMs?: readonly number[];
  },
): Promise<InstallLaunchdResult> {
  const run = opts.runLaunchctl ?? defaultLaunchctlRunner;
  const sleep = opts.sleep ?? defaultSleep;
  const uid = requireUid();
  const label = launchdLabel(opts.profile);
  const agentsDir = path.join(opts.osHomeDir, "Library", "LaunchAgents");
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  const plistPath = launchAgentPath(opts.osHomeDir, opts.profile);

  let bootout: LaunchctlResult | null = null;
  if (existsSync(plistPath)) {
    const target = `gui/${uid}/${label}`;
    bootout = await run(["bootout", target]);
    // launchd returns from bootout asynchronously; wait until `print` stops
    // seeing the old service before bootstrapping the replacement.
    for (let attempt = 0; attempt < BOOTOUT_POLL_ATTEMPTS; attempt += 1) {
      const print = await run(["print", target]);
      if (print.code !== 0) break;
      if (attempt < BOOTOUT_POLL_ATTEMPTS - 1) {
        await sleep(BOOTOUT_POLL_INTERVAL_MS);
      }
    }
  }

  writeFileSync(plistPath, renderLaunchdPlist(opts), { mode: 0o600 });
  // mode only applies at creation: tighten a pre-existing loose plist too.
  chmodSync(plistPath, 0o600);

  const bootstrap = await bootstrapWithRetry(
    run,
    uid,
    plistPath,
    sleep,
    opts.bootstrapRetryDelaysMs,
  );
  if (bootstrap.code !== 0) {
    const detail = bootstrap.stderr.trim() || bootstrap.stdout.trim() || `exit code ${bootstrap.code}`;
    throw new Error(`launchctl bootstrap failed for ${label}: ${detail}`);
  }
  return { label, uid, plistPath, bootout, bootstrap };
}

export interface UninstallLaunchdResult {
  label: string;
  uid: number;
  plistPath: string;
  bootout: LaunchctlResult;
  /** True iff the plist file existed and was removed. */
  removed: boolean;
}

/**
 * Uninstalls the launchd user agent: bootout (errors ignored) and unlink the
 * plist (ENOENT ignored).
 */
export async function uninstallLaunchdService(opts: {
  osHomeDir: string;
  profile: string;
  runLaunchctl?: LaunchctlRunner;
}): Promise<UninstallLaunchdResult> {
  const run = opts.runLaunchctl ?? defaultLaunchctlRunner;
  const uid = requireUid();
  const label = launchdLabel(opts.profile);
  const plistPath = launchAgentPath(opts.osHomeDir, opts.profile);

  const bootout = await run(["bootout", `gui/${uid}/${label}`]);
  let removed = false;
  try {
    rmSync(plistPath, { force: false });
    removed = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return { label, uid, plistPath, bootout, removed };
}

/**
 * Maps a high-level service action to launchctl invocations, always probing
 * the live state with `launchctl print gui/<uid>/<label>` first so the
 * KeepAlive=true plist is never fought with a plain signal:
 * - status  -> the print probe itself: `loaded` = exit 0, `installed` (when
 *   `osHomeDir` is given) = the plist file exists; `method: "print"`.
 * - stop    -> loaded: `launchctl bootout gui/<uid>/<label>` — launchd stops
 *   restarting the daemon while the plist stays on disk (the service stays
 *   installed); `method: "bootout"`, `loaded` = the bootout failed. Not
 *   loaded: a no-op success without booting anything out; `method: "print"`,
 *   `loaded: false`.
 * - start   -> loaded: `launchctl kickstart gui/<uid>/<label>` (`method:
 *   "kickstart"`). Not loaded: `launchctl bootstrap gui/<uid> <plistPath>`
 *   (`method: "bootstrap"`), which needs `osHomeDir` to resolve the plist
 *   path — without it a code-1 result with an explanatory stderr is returned.
 * - restart -> loaded: `launchctl kickstart -k gui/<uid>/<label>` (`method:
 *   "kickstart-k"`); not loaded: the same bootstrap path as start.
 * `loaded` always reflects the state AFTER the action; every invocation goes
 * through `run` (`opts.runLaunchctl ?? defaultLaunchctlRunner`), so callers
 * keep their redacting runner in the loop.
 */
export async function launchctlServiceAction(
  action: LaunchctlServiceAction,
  opts: {
    profile: string;
    osHomeDir?: string;
    runLaunchctl?: LaunchctlRunner;
    sleep?: (ms: number) => Promise<void>;
    bootstrapRetryDelaysMs?: readonly number[];
  },
): Promise<LaunchctlActionStatus> {
  const run = opts.runLaunchctl ?? defaultLaunchctlRunner;
  const sleep = opts.sleep ?? defaultSleep;
  const uid = requireUid();
  const label = launchdLabel(opts.profile);
  const target = `gui/${uid}/${label}`;

  if (action === "status") {
    const print = await run(["print", target]);
    const installed =
      opts.osHomeDir !== undefined ? existsSync(launchAgentPath(opts.osHomeDir, opts.profile)) : undefined;
    return { ...print, loaded: print.code === 0, ...(installed !== undefined ? { installed } : {}), method: "print" };
  }

  const probe = await run(["print", target]);
  const loaded = probe.code === 0;

  if (action === "stop") {
    if (!loaded) {
      // Already booted out: nothing to do, and the plist stays on disk.
      return { code: 0, stdout: "", stderr: "", loaded: false, method: "print" };
    }
    const bootout = await run(["bootout", target]);
    return { ...bootout, loaded: bootout.code !== 0, method: "bootout" };
  }

  // start / restart
  if (loaded) {
    const args = action === "start" ? ["kickstart", target] : ["kickstart", "-k", target];
    const kickstart = await run(args);
    return {
      ...kickstart,
      loaded: kickstart.code === 0,
      method: action === "start" ? "kickstart" : "kickstart-k",
    };
  }
  if (opts.osHomeDir === undefined) {
    return {
      code: 1,
      stdout: "",
      stderr: "osHomeDir is required to bootstrap an unloaded service",
      loaded: false,
      method: "bootstrap",
    };
  }
  const bootstrap = await bootstrapWithRetry(
    run,
    uid,
    launchAgentPath(opts.osHomeDir, opts.profile),
    sleep,
    opts.bootstrapRetryDelaysMs,
  );
  return { ...bootstrap, loaded: bootstrap.code === 0, method: "bootstrap" };
}

export interface LaunchdServiceState {
  /** null when osHomeDir was not given (unknown), otherwise plist existence. */
  installed: boolean | null;
  loaded: boolean;
  /** true iff `launchctl print` output contains a `state = running` line. */
  running: boolean;
  pid: number | null;
  lastExitCode: number | null;
  plistPath: string | null;
  print: LaunchctlResult;
}

/**
 * Snapshot of the launchd user agent for `herald doctor`: runs the same
 * `launchctl print gui/<uid>/<label>` probe as launchctlServiceAction and
 * parses the (already redacted) tab-indented output. `pid` comes from a
 * `pid = <n>` line, `lastExitCode` from a `last exit code = <n>` line; when
 * the service is not loaded both are null and `running` is false.
 */
export async function readLaunchdServiceState(opts: {
  profile: string;
  osHomeDir?: string;
  runLaunchctl?: LaunchctlRunner;
}): Promise<LaunchdServiceState> {
  const run = opts.runLaunchctl ?? defaultLaunchctlRunner;
  const uid = requireUid();
  const target = `gui/${uid}/${launchdLabel(opts.profile)}`;
  const print = await run(["print", target]);
  const loaded = print.code === 0;

  const parseLine = (regex: RegExp): number | null => {
    const match = regex.exec(print.stdout);
    return match ? Number.parseInt(match[1], 10) : null;
  };
  const plistPath = opts.osHomeDir !== undefined ? launchAgentPath(opts.osHomeDir, opts.profile) : null;

  return {
    installed: plistPath !== null ? existsSync(plistPath) : null,
    loaded,
    running: loaded && /^\s*state\s*=\s*running\s*$/m.test(print.stdout),
    pid: loaded ? parseLine(/^\s*pid\s*=\s*(\d+)\s*$/m) : null,
    lastExitCode: loaded ? parseLine(/^\s*last exit code\s*=\s*(-?\d+)/m) : null,
    plistPath,
    print,
  };
}
