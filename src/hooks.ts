import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, statSync, type Stats } from "node:fs";
import * as path from "node:path";
import { buildSafeAcpEnv, HUB_SECRET_ENV_KEYS } from "./acp/env";
import { redactSecrets, redactSecretsDeep } from "./redact";
import { errorMessage } from "./util";

/**
 * Lifecycle event hooks (chat-ops spec §6): for every event the daemon fires,
 * each regular user-owned executable named `<event>` or `<event>.<ext>` in
 * `<home>/hooks/` runs with the JSON payload on stdin and `AGY_HUB_*`
 * environment variables. Fire-and-forget by contract: `runHooks` never throws
 * and never delays the event it observes.
 */

/** Every lifecycle event a hook file can be named after (order is the documented order). */
export const HOOK_EVENT_NAMES = [
  "daemon_started",
  "task_started",
  "task_finished",
  "task_recovered",
  "approval_needed",
  "approval_resolved",
  "cron_fired",
  "skill_learned",
  "skill_proposed",
] as const;
export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

export const HOOK_DIR_NAME = "hooks";
export const DEFAULT_HOOK_TIMEOUT_SEC = 30;
/** Bytes kept per stream (stdout / stderr) for the daemon log. */
export const HOOK_OUTPUT_TAIL_MAX_BYTES = 2048;
/** Milliseconds between SIGTERM and SIGKILL for a hook that ignores SIGTERM (mirrors defaultRunCommand). */
const HOOK_KILL_GRACE_MS = 2000;
/** Dispatcher `idle()` poll interval (mirrors createReflectionHook.idle in daemon.ts). */
const HOOK_IDLE_POLL_MS = 10;

export type HookFileProblem =
  | "not_a_regular_file" // a directory / socket / etc. named like an event
  | "not_owned_by_user"
  | "writable_by_group_or_other" // mode & 0o022 !== 0
  | "not_executable"; // owner execute bit (mode & 0o100) missing

export interface HookFileCheck {
  /** Entry name inside hooks/. */
  name: string;
  /** Absolute path. */
  path: string;
  ok: boolean;
  problem?: HookFileProblem;
  /** The event this file's name selects; null when the name matches no known event. */
  event: HookEventName | null;
}

export interface HookRunOptions {
  homeDir: string;
  /** hooks.enabled; default true. */
  enabled?: boolean;
  /** hooks.timeoutSec; default 30 (fractions allowed for tests). */
  timeoutSec?: number;
  /** Secret values redacted from the payload and from the logged output tails; default []. */
  secrets?: string[];
  /** Diagnostic logger; default no-op. Must be called inside try/catch (a throwing logger must not break a run). */
  log?: (message: string) => void;
  /** Current uid for the ownership check; default `process.getuid?.() ?? null`. */
  uid?: number | null;
  /** Base environment factory; default `() => buildSafeAcpEnv()`. */
  baseEnv?: () => Record<string, string>;
  /** Default `join(homeDir, "hooks")`. */
  hooksDir?: string;
  /** When fired, every still-running hook of this run is killed (SIGTERM, SIGKILL after 2 s) and logged as aborted. */
  signal?: AbortSignal;
}

export interface HookRunSummary {
  event: string;
  /** File names that were started. */
  ran: string[];
  /** Subset of `ran` that did NOT end with exit code 0: non-zero exit, timeout, spawn failure, abort. */
  failed: string[];
  /** Files named for the event that failed the security check (with `problem`). */
  skipped: HookFileCheck[];
}

// ---------------------------------------------------------------------------
// Name -> event mapping and security checks
// ---------------------------------------------------------------------------

/** `name === event` or `name === event + "." + <one segment of [A-Za-z0-9]+>`; otherwise null. */
export function hookEventOfName(name: string): HookEventName | null {
  for (const event of HOOK_EVENT_NAMES) {
    if (name === event) return event;
    const extension = name.slice(event.length + 1);
    if (name.startsWith(`${event}.`) && /^[A-Za-z0-9]+$/.test(extension)) return event;
  }
  return null;
}

/**
 * stat-based security check of one entry (statSync follows symlinks: the
 * TARGET's owner/mode decide). `uid === null` means "uid unknown" -> the
 * ownership check is skipped (mode bits still apply). Missing/unstatable
 * paths and non-regular files are reported as `not_a_regular_file`.
 * Ownership is checked before the mode bits.
 */
export function checkHookFile(filePath: string, name: string, uid: number | null): HookFileCheck {
  const base: HookFileCheck = { name, path: filePath, ok: false, event: hookEventOfName(name) };
  let stat: Stats;
  try {
    stat = statSync(filePath);
  } catch {
    return { ...base, problem: "not_a_regular_file" };
  }
  if (!stat.isFile()) return { ...base, problem: "not_a_regular_file" };
  if (uid !== null && stat.uid !== uid) return { ...base, problem: "not_owned_by_user" };
  if ((stat.mode & 0o022) !== 0) return { ...base, problem: "writable_by_group_or_other" };
  if ((stat.mode & 0o100) === 0) return { ...base, problem: "not_executable" };
  return { ...base, ok: true };
}

/** Every non-dot entry of `hooksDir` sorted by name (dotfiles ignored). [] when the dir is missing/unreadable. */
export function inspectHookFiles(hooksDir: string, uid: number | null): HookFileCheck[] {
  let names: string[];
  try {
    names = readdirSync(hooksDir).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
  return names
    .sort()
    .map((name) => checkHookFile(path.join(hooksDir, name), name, uid));
}

/** Files named for `event`, in name order: the ones that pass the check plus the skipped ones with reasons. */
export function selectHookFiles(
  hooksDir: string,
  event: HookEventName,
  uid: number | null,
): { selected: HookFileCheck[]; skipped: HookFileCheck[] } {
  const selected: HookFileCheck[] = [];
  const skipped: HookFileCheck[] = [];
  for (const check of inspectHookFiles(hooksDir, uid)) {
    if (check.event !== event) continue;
    if (check.ok) selected.push(check);
    else skipped.push(check);
  }
  return { selected, skipped };
}

// ---------------------------------------------------------------------------
// Hook environment and payload
// ---------------------------------------------------------------------------

/** `{ ...baseEnv minus HUB_SECRET_ENV_KEYS, AGY_HUB_EVENT, AGY_HUB_HOME, AGY_HUB_HOOK }`. */
export function buildHookEnv(args: {
  baseEnv: Record<string, string>;
  event: string;
  homeDir: string;
  hookPath: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const secretKeys = HUB_SECRET_ENV_KEYS as readonly string[];
  for (const [key, value] of Object.entries(args.baseEnv)) {
    if (secretKeys.includes(key)) continue;
    env[key] = value;
  }
  env.AGY_HUB_EVENT = args.event;
  env.AGY_HUB_HOME = args.homeDir;
  env.AGY_HUB_HOOK = args.hookPath;
  return env;
}

/**
 * Throws when `value` contains a circular reference — i.e. exactly what
 * JSON.stringify would reject. Only TRUE cycles throw: seen is maintained as
 * a path stack (added on enter, removed on exit), so a DAG reference renders
 * through twice without a false positive.
 */
function assertNoCycles(value: unknown, seen: WeakSet<object>): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) throw new Error("payload contains a circular reference");
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoCycles(item, seen);
  } else {
    for (const item of Object.values(value)) assertNoCycles(item, seen);
  }
  seen.delete(value);
}

/** `JSON.stringify(redactSecretsDeep(payload, secrets)) + "\n"`. Throws on circular payloads (runHooks catches). */
export function serializeHookPayload(payload: unknown, secrets: string[]): string {
  assertNoCycles(payload, new WeakSet());
  return `${JSON.stringify(redactSecretsDeep(payload, secrets))}\n`;
}

// ---------------------------------------------------------------------------
// Hook execution
// ---------------------------------------------------------------------------

/**
 * Rolling tail: keeps the last `keepBytes` bytes of a stream. `keepBytes` is
 * larger than the logged tail so that redaction (done later, on the kept
 * bytes) sees every secret that touches the logged window: a secret can never
 * straddle the kept window's edge because the window is at least one
 * secret-length longer than what is logged.
 */
function appendTail(existing: Buffer, chunk: Buffer, keepBytes: number): Buffer {
  const merged = existing.length === 0 ? chunk : Buffer.concat([existing, chunk]);
  return merged.length > keepBytes ? merged.subarray(merged.length - keepBytes) : merged;
}

/** Longest secret in bytes (0 without secrets): the carry the tail keeps for redaction. */
function maxSecretBytes(secrets: readonly string[]): number {
  let longest = 0;
  for (const secret of secrets) {
    if (secret.length > 0) longest = Math.max(longest, Buffer.byteLength(secret, "utf8"));
  }
  return longest;
}

/**
 * Redacts a kept tail BEFORE cutting it to the logged size, so a secret that
 * crosses the 2 KB boundary is replaced whole instead of leaking a fragment
 * (mirrors the scheduler's redact-then-tail order for script output).
 */
function redactedTail(tail: Buffer, secrets: string[]): string {
  const bytes = Buffer.from(redactSecrets(tail.toString("utf8"), secrets), "utf8");
  // Cut in BYTES (the carry is sized in bytes too), so a multi-byte tail can
  // never reach back into the carry.
  return bytes.length > HOOK_OUTPUT_TAIL_MAX_BYTES ? bytes.subarray(bytes.length - HOOK_OUTPUT_TAIL_MAX_BYTES).toString("utf8") : bytes.toString("utf8");
}

/** Outcome of one hook attempt: `ok === false` means the hook counted as failed. */
interface HookAttempt {
  name: string;
  ok: boolean;
}

/**
 * Run ONE selected hook file. Mirrors the scheduler's `defaultRunCommand`:
 * detached spawn (own process group), concurrent pipe reads keeping only the
 * tail, SIGTERM timeout with a SIGKILL escalation, abort-signal support.
 * Never throws; resolves with the attempt result.
 */
async function runOneHook(
  event: HookEventName,
  check: HookFileCheck,
  serialized: string,
  opts: HookRunOptions,
  baseEnv: Record<string, string>,
  log: (message: string) => void,
): Promise<HookAttempt> {
  const label = `${event}/${check.name}`;
  let env: Record<string, string>;
  try {
    env = buildHookEnv({
      baseEnv,
      event,
      homeDir: opts.homeDir,
      hookPath: check.path,
    });
  } catch (err) {
    log(`hooks: ${label}: failed to start: ${errorMessage(err)}`);
    return { name: check.name, ok: false };
  }

  return await new Promise<HookAttempt>((resolve) => {
    let child: ChildProcess;
    try {
      // Detached: the hook becomes a process-group leader, so a timeout or
      // abort kills everything the hook spawned, not just the hook itself.
      child = spawn(check.path, [], {
        cwd: opts.homeDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      log(`hooks: ${label}: failed to start: ${errorMessage(err)}`);
      resolve({ name: check.name, ok: false });
      return;
    }

    // The hook may exit before reading stdin: an EPIPE on stdin must never throw.
    child.stdin?.on("error", () => {});

    // Read both streams concurrently from the start (a hook may write more
    // than the pipe buffer), keeping only the tail bytes for the daemon log —
    // plus a carry of one secret-length so redaction sees whole secrets.
    const secrets = opts.secrets ?? [];
    const keepBytes = HOOK_OUTPUT_TAIL_MAX_BYTES + Math.max(0, maxSecretBytes(secrets) - 1);
    let stdoutTail: Buffer = Buffer.alloc(0);
    let stderrTail: Buffer = Buffer.alloc(0);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutTail = appendTail(stdoutTail, chunk, keepBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = appendTail(stderrTail, chunk, keepBytes);
    });

    const timeoutSec = opts.timeoutSec ?? DEFAULT_HOOK_TIMEOUT_SEC;
    const timeoutMs = Math.max(1, Math.round(timeoutSec * 1000));
    let timedOut = false;
    let aborted = false;
    let sigkillSent = false;
    const pid = child.pid;
    const kill = (name: NodeJS.Signals): void => {
      if (pid === undefined) return;
      // SIGTERM may be sent by both the timeout and the abort path; SIGKILL only once.
      if (name === "SIGKILL") {
        if (sigkillSent) return;
        sigkillSent = true;
      }
      try {
        process.kill(-pid, name);
      } catch {
        try {
          child.kill(name);
        } catch {
          // Already exited.
        }
      }
    };

    let escalateTimer: ReturnType<typeof setTimeout> | null = null;
    let abortEscalateTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      escalateTimer = setTimeout(() => kill("SIGKILL"), HOOK_KILL_GRACE_MS);
      escalateTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    // Abort (daemon shutdown): same escalation, so a hook that ignores SIGTERM
    // still releases its run.
    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      kill("SIGTERM");
      abortEscalateTimer = setTimeout(() => kill("SIGKILL"), HOOK_KILL_GRACE_MS);
      abortEscalateTimer.unref?.();
    };
    const signal = opts.signal;
    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }

    const logTails = (): void => {
      for (const [stream, tail] of [
        ["stdout", stdoutTail],
        ["stderr", stderrTail],
      ] as const) {
        const text = redactedTail(tail, secrets).trim();
        if (text.length > 0) log(`hooks: ${label} ${stream}: ${text}`);
      }
    };

    let done = false;
    const finish = (attempt: HookAttempt): void => {
      if (done) return;
      done = true;
      clearTimeout(timeoutTimer);
      if (escalateTimer !== null) clearTimeout(escalateTimer);
      if (abortEscalateTimer !== null) clearTimeout(abortEscalateTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(attempt);
    };

    child.once("error", (err: Error) => {
      log(`hooks: ${label}: failed to start: ${errorMessage(err)}`);
      finish({ name: check.name, ok: false });
    });
    // "close" (not "exit"): fires once the pipes have flushed, so the tails are complete.
    child.once("close", (code: number | null, signalName: NodeJS.Signals | null) => {
      if (aborted) {
        log(`hooks: ${label}: aborted (daemon shutdown)`);
      } else if (timedOut) {
        log(`hooks: ${label}: timed out after ${timeoutSec}s (killed)`);
      } else if (code === 0) {
        log(`hooks: ${label}: ok`);
      } else {
        log(`hooks: ${label}: exited with code ${typeof code === "number" ? code : (signalName ?? "unknown")}`);
      }
      logTails();
      finish({ name: check.name, ok: !aborted && !timedOut && code === 0 });
    });

    // Hand the payload to the hook, then close stdin. A dead hook causes
    // EPIPE, swallowed by the stdin error listener above.
    try {
      child.stdin?.end(serialized);
    } catch {
      // The hook exited before reading stdin.
    }
  });
}

/**
 * Fire-and-forget lifecycle event hook runner. NEVER throws synchronously;
 * the returned promise NEVER rejects. Resolves once every selected hook has
 * exited or been killed. No-op (empty lists, no log line) when `enabled` is
 * false, the hooks dir is missing, or nothing is named for the event.
 */
export async function runHooks(
  event: HookEventName,
  payload: unknown,
  opts: HookRunOptions,
): Promise<HookRunSummary> {
  const log = (message: string): void => {
    try {
      opts.log?.(message);
    } catch {
      // A throwing logger must not break a run.
    }
  };
  const empty: HookRunSummary = { event, ran: [], failed: [], skipped: [] };
  try {
    if (!(HOOK_EVENT_NAMES as readonly string[]).includes(event)) {
      log(`hooks: unknown event "${String(event)}"`);
      return empty;
    }
    if (opts.enabled === false) return empty;

    const hooksDir = opts.hooksDir ?? path.join(opts.homeDir, HOOK_DIR_NAME);
    const uid = opts.uid ?? process.getuid?.() ?? null;
    const { selected, skipped } = selectHookFiles(hooksDir, event, uid);
    for (const check of skipped) {
      log(`hooks: ${event}/${check.name}: skipped (${check.problem})`);
    }
    if (selected.length === 0) return { event, ran: [], failed: [], skipped };

    let serialized: string;
    try {
      serialized = serializeHookPayload(payload, opts.secrets ?? []);
    } catch (err) {
      log(`hooks: ${event}: failed to serialize payload: ${errorMessage(err)}`);
      return { event, ran: [], failed: [], skipped };
    }
    // One sanitized base environment per run (shared by every hook of this
    // event): building it walks the nvm dir / PATH, so it is not done per file.
    let baseEnv: Record<string, string>;
    try {
      baseEnv = opts.baseEnv?.() ?? buildSafeAcpEnv();
    } catch (err) {
      log(`hooks: ${event}: failed to build the hook environment: ${errorMessage(err)}`);
      return { event, ran: [], failed: [], skipped };
    }

    // All selected hooks run in parallel; every attempt resolves (never rejects).
    const attempts = await Promise.all(selected.map((check) => runOneHook(event, check, serialized, opts, baseEnv, log)));
    const ran: string[] = [];
    const failed: string[] = [];
    for (const attempt of attempts) {
      ran.push(attempt.name);
      if (!attempt.ok) failed.push(attempt.name);
    }
    return { event, ran, failed, skipped };
  } catch (err) {
    log(`hooks: ${event}: ${errorMessage(err)}`);
    return empty;
  }
}

// ---------------------------------------------------------------------------
// Daemon-facing dispatcher
// ---------------------------------------------------------------------------

/** Daemon-facing handle that tracks in-flight runs for a bounded shutdown. */
export interface HookDispatcher {
  /** Never throws; starts runHooks without awaiting it. An unknown event name (bad cast) is a logged no-op. */
  fire(event: HookEventName, payload: unknown): void;
  /** Number of hook runs currently in flight. */
  readonly inFlight: number;
  /**
   * Kills every in-flight hook (their runs still resolve) and drains the
   * dispatcher: every later `fire` is a no-op. The daemon calls it during
   * teardown, whose remaining stop() steps raise further events (`cron_fired`
   * for aborted ticks, `approval_resolved` for cancelled approvals,
   * `task_finished` for interrupted tasks) that must not spawn processes
   * nobody waits for. Idempotent.
   */
  abort(): void;
  /** Resolves once `inFlight === 0` or after `timeoutMs` (default 2000). */
  idle(timeoutMs?: number): Promise<void>;
}

/** Creates the dispatcher the daemon uses to fire lifecycle events. */
export function createHookDispatcher(opts: HookRunOptions): HookDispatcher {
  const runs = new Set<AbortController>();
  /** Set by abort(): the daemon is shutting down, later events are not delivered. */
  let drained = false;
  const log = (message: string): void => {
    try {
      opts.log?.(message);
    } catch {
      // A broken logger must not break the dispatcher.
    }
  };
  return {
    get inFlight(): number {
      return runs.size;
    },
    fire(event: HookEventName, payload: unknown): void {
      try {
        if (drained) return;
        if (!(HOOK_EVENT_NAMES as readonly string[]).includes(event)) {
          log(`hooks: unknown event "${String(event)}"`);
          return;
        }
        const controller = new AbortController();
        runs.add(controller);
        void runHooks(event, payload, { ...opts, signal: controller.signal })
          .catch(() => {
            // runHooks never rejects; defensive only.
          })
          .finally(() => {
            runs.delete(controller);
          });
      } catch (err) {
        log(`hooks: ${event}: failed to fire: ${errorMessage(err)}`);
      }
    },
    abort(): void {
      drained = true;
      for (const controller of runs) controller.abort();
    },
    async idle(timeoutMs = 2000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (runs.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, HOOK_IDLE_POLL_MS));
      }
    },
  };
}
