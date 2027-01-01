// CronScheduler — cron/interval job runner with the monitorCommand diff-gate.
//
// Responsibilities (spec Goal 5 + Settled Design Call #2):
// - Schedules config-defined jobs: 5-field `cron` patterns via croner (with
//   optional timezone) or fixed `intervalSec` loops; both unref'd so timers
//   never keep the daemon alive by themselves.
// - Zero-cost monitor mode: a monitor job runs its external command on every
//   tick and wakes an agent ONLY when stdout changed since the previous tick
//   (identical stdout -> "unchanged", zero ACP calls, no chat message).
// - Isolation: every agent run happens in an EPHEMERAL ACP session (never
//   `loadSession`, never touching `hub_state.active_acp_session_id`), with
//   permission requests auto-denied because nobody is watching.
// - Delivery: redacted summaries are posted to the unified chat through the
//   HubOrchestrator's `postSystemMessage`, and every string persisted to
//   `cron_state` / sent to the agent / posted to chat passes through
//   `redactSecrets`.
// - Script jobs (chat-ops spec §4.1): run `/bin/sh -c` with the sanitized ACP
//   environment and NO ACP session at all; the redacted, tail-bounded output
//   is stored in `cron_state` and posted to chat per the job's `deliver` mode
//   (never with the media option — script output must not push files).
// - Project facts (memory-facts II spec §4.2): a prompt job that names a
//   `project` gets that project's facts appendix after the effective system
//   prompt append, read at every session start; script and monitor jobs
//   never do, and a job without facts sends exactly what it sent before.
// - Robustness: per-job in-flight guard, run/command timeouts, quota-aware
//   error mapping (a failed run keeps the previous output so the next tick
//   with the same stdout retries), and a validated constructor that reports
//   every configuration problem at once.

import { spawn } from "node:child_process";
import { Cron } from "croner";
import type { Database } from "bun:sqlite";
import type { AppConfig } from "../config";
import { buildSafeAcpEnv } from "../acp/env";
import {
  AcpError,
  AcpTurnError,
  isQuotaErrorValue,
  isQuotaTurnText,
  type AcpTurnEvent,
  type AgentRunner,
} from "../acp/runner";
import { MEDIA_PROTOCOL_LINE } from "../hub/prompt";
import { loadProjectMemory, renderProjectFactsAppendix } from "../memory";
import { jobBodyProblems, type CronJobKind } from "./manager";
import { redactSecrets } from "../redact";
import { errorMessage } from "../util";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One entry from `config.json`'s `cronJobs` array. */
export type CronJobDefinition = AppConfig["cronJobs"][number];

/** Outcome of a single `tickJob` call. */
export type CronTickStatus = "unchanged" | "changed" | "ok" | "error" | "skipped";

export interface CronTickResult {
  jobId: string;
  status: CronTickStatus;
  /** True iff an ephemeral ACP session was started in this tick. */
  ranAcp: boolean;
  /** Unix seconds actually persisted; 0 for skipped ticks. */
  lastRunAt: number;
  /** Unix seconds persisted in `cron_state.next_run_at`; null for skipped. */
  nextRunAt: number | null;
  /** Redacted summary posted to chat (changed/ok). */
  summary?: string;
  /** Redacted error text (error). */
  error?: string;
  /** Script jobs only: process exit code of this tick. */
  exitCode?: number;
  /** Script jobs only: redacted, tail-bounded output exactly as persisted. */
  output?: string;
  /** Script jobs only: true iff a chat message was posted for this tick. */
  delivered?: boolean;
}

export interface CronCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface CronCommandOptions {
  cwd: string;
  signal: AbortSignal;
  /**
   * Wall-clock budget for the command. The default implementation kills the
   * child (SIGTERM, then SIGKILL) when exceeded; custom implementations may
   * ignore it and enforce their own limits.
   */
  timeoutMs?: number;
}

/** Chat delivery surface; HubOrchestrator satisfies this structurally. */
export interface CronChatSink {
  /** `options.media` (spec §3.2) honours MEDIA: directives — prompt jobs only. */
  postSystemMessage(text: string, options?: { media?: boolean }): unknown;
}

/** Persisted `cron_state` row for one job. */
export interface CronStateRow {
  jobId: string;
  lastRunAt: number | null;
  lastOutput: string | null;
  lastStatus: string | null;
  lastError: string | null;
  nextRunAt: number | null;
  /** Exit code of the last script job run; null for older rows and non-script jobs. */
  lastExitCode: number | null;
}

export interface CronJobStatus {
  job: CronJobDefinition;
  state: CronStateRow | null;
}

/** Classification of one `updateJobs` call, by job id. */
export interface CronJobsUpdate {
  /** Ids present in the new list that had no timer before. */
  added: string[];
  /** Ids dropped from the list (their `cron_state` rows are kept). */
  removed: string[];
  /** Ids whose definition changed (teardown + re-register). */
  updated: string[];
  /** Ids whose definition is deep-equal to the old one (timers untouched). */
  unchanged: string[];
}

export interface CronSchedulerDeps {
  db: Database;
  jobs: CronJobDefinition[];
  /** Called ONCE per ACP run; the returned runner serves exactly one ephemeral session and is then closed. */
  runnerFactory: () => AgentRunner;
  chat: CronChatSink;
  /** Secret values redacted from every surfaced string; default []. */
  secrets?: string[];
  /** Session + command cwd; default process.cwd(). */
  cwd?: string;
  /** Fallback timezone when a job has no `timezone`. */
  defaultTimezone?: string;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Monitor command executor; default `defaultRunCommand` (/bin/sh -c via Bun.spawn). */
  runCommand?: (command: string, opts: CronCommandOptions) => Promise<CronCommandResult>;
  /** Monitor command budget in ms; default 300_000. */
  commandTimeoutMs?: number;
  /** Script job budget in ms (whole process group killed on expiry); default 300_000. */
  scriptTimeoutMs?: number;
  /** One ephemeral ACP turn budget in ms; default 3_600_000. */
  runTimeoutMs?: number;
  /** System prompt suffix for cron sessions; default: built-in unattended-cron note. A function is evaluated at every session start. */
  systemPromptAppend?: string | (() => string);
  /**
   * Hub home; with `config`, a prompt job that names a `project` gets that
   * project's facts appendix after the effective `systemPromptAppend`
   * (memory-facts II spec §4.2). The daemon passes both; script and monitor
   * jobs never use them.
   */
  homeDir?: string;
  /** The loaded config for the project facts appendix (`projects[].slug`, `memory.projectMaxChars`). */
  config?: AppConfig;
  /** Chat summary cap in chars; default 4000. */
  summaryMaxChars?: number;
  /** Per-section cap in chars for diff context sent to the agent; default 20_000. */
  diffContextMaxChars?: number;
  /** Diagnostic logger; default no-op. */
  log?: (message: string) => void;
  /**
   * Lifecycle hook (chat-ops spec §6, `cron_fired`): invoked once per tick that
   * actually ran, right after it settled. A `skipped` tick (paused job, or one
   * already in flight) never reaches it. Exceptions are swallowed.
   */
  onJobFired?: (info: CronJobFiredEvent) => void;
}

/** What `onJobFired` reports about one finished tick. */
export interface CronJobFiredEvent {
  jobId: string;
  /** Same rule as `jobKind` in `./manager`: script when scriptCommand is set, else monitor when monitorCommand is set, else prompt. */
  kind: CronJobKind;
  /** The tick status (`unchanged`, `changed`, `ok`, `error`); `error` also when the tick threw. */
  status: CronTickStatus;
  /** Script jobs: the exit code of this tick; null for every other kind. */
  exitCode: number | null;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Thrown by the CronScheduler constructor and `updateJobs` when the job list is invalid. */
export class CronConfigError extends Error {
  override name = "CronConfigError";
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default monitor command budget (ms). */
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;

/** Default script job budget (ms). */
const DEFAULT_SCRIPT_TIMEOUT_MS = 300_000;

/** Max chars kept of a script job's combined stdout+stderr (redacted first). */
export const SCRIPT_OUTPUT_TAIL_MAX_CHARS = 20_000;

/** Default one-ephemeral-ACP-turn budget (ms). */
const DEFAULT_RUN_TIMEOUT_MS = 3_600_000;

/** Default chat summary cap (chars). */
const DEFAULT_SUMMARY_MAX_CHARS = 4_000;

/** Default per-section diff context cap (chars). */
const DEFAULT_DIFF_CONTEXT_MAX_CHARS = 20_000;

/** Max chars persisted in `cron_state.last_error`. */
const MAX_ERROR_CHARS = 2_000;

/** Max diff lines emitted per side by `computeLineDiff`. */
const DIFF_MAX_LINES_PER_SIDE = 2_000;

/** Grace between SIGTERM and SIGKILL when the default executor kills a command's process group. */
const COMMAND_KILL_GRACE_MS = 2_000;

/** Max ms `stop()` waits for in-flight ticks. */
const STOP_DRAIN_TIMEOUT_MS = 10_000;

/** Default unattended-cron system prompt suffix (used verbatim when no `systemPromptAppend` dep is given). */
export const DEFAULT_CRON_SYSTEM_PROMPT_APPEND =
  "You are running as an unattended scheduled job inside herald. Nobody is watching: " +
  "permission requests are denied automatically, so do not attempt actions that need approval. " +
  "Work read-only and finish with a concise plain-text summary for the user's chat.";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Splits text into lines, normalizing CRLF and ignoring one trailing newline. */
function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "")
    .split("\n");
}

function countLines(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** Emits (once per surplus occurrence, in first-appearance order) the lines whose count in `own` exceeds `other`. */
function pickSurplusLines(lines: string[], own: Map<string, number>, other: Map<string, number>, cap: number): string[] {
  const out: string[] = [];
  const emitted = new Set<string>();
  for (const line of lines) {
    if (out.length >= cap) break;
    if (emitted.has(line)) continue;
    emitted.add(line);
    const surplus = (own.get(line) ?? 0) - (other.get(line) ?? 0);
    for (let i = 0; i < surplus && out.length < cap; i++) {
      out.push(line);
    }
  }
  return out;
}

/**
 * Deterministic, bounded, line-based diff between two outputs (multiset
 * semantics: repeated lines are counted). Capped at 2000 lines per side.
 */
export function computeLineDiff(
  previous: string,
  next: string,
): { added: string[]; removed: string[] } {
  const previousLines = splitLines(previous);
  const nextLines = splitLines(next);
  const previousCounts = countLines(previousLines);
  const nextCounts = countLines(nextLines);
  return {
    added: pickSurplusLines(nextLines, nextCounts, previousCounts, DIFF_MAX_LINES_PER_SIDE),
    removed: pickSurplusLines(previousLines, previousCounts, nextCounts, DIFF_MAX_LINES_PER_SIDE),
  };
}

/** Truncates keeping the head; the marker states how many chars were dropped. */
function truncateWithMarker(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… [truncated ${text.length - maxChars} chars]`;
}

/** Truncates keeping the tail (for error text); the marker states how many chars were dropped. */
function tailWithMarker(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `… [truncated ${trimmed.length - maxChars} chars]\n${trimmed.slice(-maxChars)}`;
}

/** Header used by every cron chat notice. */
export function buildChatHeader(jobId: string): string {
  return `⏰ cron ${jobId}`;
}

/** Header of a script job's chat notice; carries the exit code. */
export function buildScriptChatHeader(jobId: string, exitCode: number): string {
  return `⚙️ cron ${jobId} (exit ${exitCode})`;
}

/**
 * Combines a script job's stdout and stderr: the non-empty (after trim) parts
 * joined with "\n"; "" when both are empty.
 */
export function combineScriptOutput(stdout: string, stderr: string): string {
  const parts: string[] = [];
  const stdoutTrimmed = stdout.trim();
  const stderrTrimmed = stderr.trim();
  if (stdoutTrimmed.length > 0) parts.push(stdoutTrimmed);
  if (stderrTrimmed.length > 0) parts.push(stderrTrimmed);
  return parts.join("\n");
}

/**
 * Keeps the LAST `max` chars of a script job's output; when longer, a
 * `… [truncated N chars]` marker line is prefixed. Unlike `tailWithMarker` the
 * text is not trimmed first (exact bytes matter: this is what gets persisted).
 */
export function tailScriptOutput(text: string, max: number = SCRIPT_OUTPUT_TAIL_MAX_CHARS): string {
  if (text.length <= max) return text;
  return `… [truncated ${text.length - max} chars]\n${text.slice(-max)}`;
}

/**
 * Builds the agent prompt for a monitor tick with changed output.
 *
 * A configured `job.prompt` comes first verbatim; otherwise a default
 * instruction is used. Context sections (`## Diff` plus previous/new output)
 * are each bounded by `diffContextMaxChars` with an explicit truncation
 * marker. The file-delivery protocol (spec §3.7) follows as its own closing
 * paragraph.
 */
export function buildMonitorPrompt(
  job: CronJobDefinition,
  previousOutput: string | null,
  newOutput: string,
  diffContextMaxChars: number = DEFAULT_DIFF_CONTEXT_MAX_CHARS,
): string {
  const instruction =
    job.prompt !== undefined && job.prompt.trim().length > 0
      ? job.prompt.trim()
      : `The monitor command \`${job.monitorCommand ?? ""}\` produced new output. Compare previous vs new ` +
        "output, state concisely what changed and whether anything needs the user's attention. " +
        "Reply with a short summary only.";
  const sections: string[] = [instruction];
  if (previousOutput !== null) {
    const diff = computeLineDiff(previousOutput, newOutput);
    if (diff.added.length > 0 || diff.removed.length > 0) {
      const diffText = [
        ...diff.removed.map((line) => `- ${line}`),
        ...diff.added.map((line) => `+ ${line}`),
      ].join("\n");
      sections.push(`## Diff\n${truncateWithMarker(diffText, diffContextMaxChars)}`);
    }
    sections.push(`## Previous output\n${truncateWithMarker(previousOutput, diffContextMaxChars)}`);
  }
  sections.push(`## New output\n${truncateWithMarker(newOutput, diffContextMaxChars)}`);
  sections.push(MEDIA_PROTOCOL_LINE);
  return sections.join("\n\n");
}

/** Reads the persisted `cron_state` row for one job, or null when absent. */
export function readCronState(db: Database, jobId: string): CronStateRow | null {
  const row = db
    .query<{
      job_id: string;
      last_run_at: number | null;
      last_output: string | null;
      last_status: string | null;
      last_error: string | null;
      next_run_at: number | null;
      last_exit_code: number | null;
    }, [string]>("SELECT job_id, last_run_at, last_output, last_status, last_error, next_run_at, last_exit_code FROM cron_state WHERE job_id = ?")
    .get(jobId);
  if (!row) return null;
  return {
    jobId: row.job_id,
    lastRunAt: row.last_run_at,
    lastOutput: row.last_output,
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextRunAt: row.next_run_at,
    lastExitCode: row.last_exit_code,
  };
}

// ---------------------------------------------------------------------------
// Default monitor command executor
// ---------------------------------------------------------------------------

/**
 * Runs `command` via `/bin/sh -c` in a sanitized environment
 * (`buildSafeAcpEnv`: hub secrets stripped, Node-24 PATH prefix). Reads both
 * pipes concurrently, honours `opts.signal`, and enforces `opts.timeoutMs`
 * (default 300_000) by killing the child: SIGTERM first, SIGKILL after ~2 s.
 */
export async function defaultRunCommand(command: string, opts: CronCommandOptions): Promise<CronCommandResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  // Detached: the shell becomes a process-group leader, so a timeout or abort
  // kills every process the script spawned, not just the shell itself.
  const child = spawn("/bin/sh", ["-c", command], {
    detached: true,
    env: buildSafeAcpEnv(),
    cwd: opts.cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", () => resolve({ code: -1, signal: null }));
    // "close" (not "exit"): fires once the pipes have flushed, so stdout/stderr are complete.
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  let timedOut = false;
  let escalateTimer: ReturnType<typeof setTimeout> | null = null;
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
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    kill("SIGTERM");
    escalateTimer = setTimeout(() => kill("SIGKILL"), COMMAND_KILL_GRACE_MS);
    escalateTimer.unref?.();
  }, timeoutMs);
  timeoutTimer.unref?.();
  const onAbort = (): void => kill("SIGTERM");
  opts.signal.addEventListener("abort", onAbort, { once: true });
  if (opts.signal.aborted) onAbort();

  try {
    const { code } = await exited;
    return { stdout, stderr, exitCode: typeof code === "number" ? code : -1, timedOut };
  } finally {
    clearTimeout(timeoutTimer);
    if (escalateTimer !== null) clearTimeout(escalateTimer);
    opts.signal.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Collects one human-readable problem string per invalid job (never throws). */
export function collectJobProblems(jobs: CronJobDefinition[], defaultTimezone?: string): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  jobs.forEach((job, index) => {
    const hasId = typeof job.id === "string" && job.id.trim().length > 0;
    const label = hasId ? `"${job.id}"` : `#${index}`;
    if (!hasId) {
      problems.push(`job ${label}: id must be a non-empty string`);
    } else if (seenIds.has(job.id)) {
      problems.push(`job "${job.id}": duplicate id`);
    }
    if (hasId) seenIds.add(job.id);

    const hasCron = job.cron !== undefined;
    const hasInterval = job.intervalSec !== undefined;
    if (hasCron && hasInterval) {
      problems.push(`job ${label}: specify either cron or intervalSec, not both`);
    } else if (!hasCron && !hasInterval) {
      problems.push(`job ${label}: specify either cron or intervalSec`);
    }
    if (hasInterval && (job.intervalSec as number) < 1) {
      problems.push(`job ${label}: intervalSec must be >= 1`);
    }
    if (hasCron) {
      try {
        // Paused + unnamed: validates the pattern/timezone without registering
        // a timer or appearing in croner's scheduledJobs.
        new Cron(job.cron as string, { timezone: job.timezone ?? defaultTimezone, paused: true });
      } catch (err) {
        problems.push(`job ${label}: invalid cron pattern ${JSON.stringify(job.cron)} (${errorMessage(err)})`);
      }
    }
    if (job.monitorCommand !== undefined && job.monitorCommand.trim().length === 0) {
      problems.push(`job ${label}: monitorCommand must be non-empty when present`);
    }
    if (job.prompt !== undefined && job.prompt.trim().length === 0) {
      problems.push(`job ${label}: prompt must be non-empty when present`);
    }
    if (job.scriptCommand !== undefined && job.scriptCommand.trim().length === 0) {
      problems.push(`job ${label}: scriptCommand must be non-empty when present`);
    }
    // Job kinds (chat-ops spec §4.1): one shared rule with `cron add`
    // (`jobBodyProblems` in ./manager), so the two cannot drift. `paused` is
    // valid for every kind and checked nowhere here.
    problems.push(...jobBodyProblems(job, `job ${label}: `));
  });
  return problems;
}

/**
 * Deterministic JSON for deep-comparing job definitions across a hot reload:
 * object keys are sorted so key order never marks a job "updated".
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// ---------------------------------------------------------------------------
// CronScheduler
// ---------------------------------------------------------------------------

/** Outcome of one ephemeral agent turn. */
type TurnOutcome = { ok: true; summary: string } | { ok: false; error: string };

interface IntervalTimers {
  initial: ReturnType<typeof setTimeout> | null;
  /** Armed when `initial` fires so the cadence is anchored to the first run, not to start(). */
  repeating: ReturnType<typeof setInterval> | null;
}

export class CronScheduler {
  private readonly db: Database;
  /** Mutable AFTER construction: `updateJobs` hot-reloads this list (spec §5.2). */
  private jobs: CronJobDefinition[];
  private readonly deps: CronSchedulerDeps;
  private readonly jobsById = new Map<string, CronJobDefinition>();
  /** Paused, unnamed croner handles used for validation and next-run math. */
  private readonly patternHandles = new Map<string, Cron>();
  /** Active named croner jobs created by start(), removed by stop(). */
  private readonly activeCronJobs = new Map<string, Cron>();
  private readonly intervalTimers = new Map<string, IntervalTimers>();
  /** Per-job in-flight guard (jobId set while a tick runs). */
  private readonly inFlight = new Set<string>();
  private readonly inFlightPromises = new Map<string, Promise<CronTickResult>>();
  private readonly runControllers = new Map<string, AbortController>();

  private secrets: string[];
  private config: AppConfig | undefined;
  private readonly cwd: string;
  private readonly commandTimeoutMs: number;
  private scriptTimeoutMs: number;
  private readonly runTimeoutMs: number;
  private readonly summaryMaxChars: number;
  private readonly diffContextMaxChars: number;
  private readonly systemPromptAppend: string | (() => string);
  private readonly log: (message: string) => void;
  private readonly nowFn: () => number;

  private isRunning = false;

  constructor(deps: CronSchedulerDeps) {
    this.deps = deps;
    this.db = deps.db;
    this.jobs = deps.jobs;
    this.secrets = [...(deps.secrets ?? [])];
    this.config = deps.config;
    this.cwd = deps.cwd ?? process.cwd();
    this.commandTimeoutMs = deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.scriptTimeoutMs = deps.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
    this.runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.summaryMaxChars = deps.summaryMaxChars ?? DEFAULT_SUMMARY_MAX_CHARS;
    this.diffContextMaxChars = deps.diffContextMaxChars ?? DEFAULT_DIFF_CONTEXT_MAX_CHARS;
    this.systemPromptAppend = deps.systemPromptAppend ?? DEFAULT_CRON_SYSTEM_PROMPT_APPEND;
    this.log = deps.log ?? (() => {});
    this.nowFn = deps.now ?? (() => Math.floor(Date.now() / 1000));

    const problems = collectJobProblems(this.jobs, deps.defaultTimezone);
    if (problems.length > 0) {
      throw new CronConfigError(`Invalid cron configuration:\n- ${problems.join("\n- ")}`);
    }
    this.replaceJobs(deps.jobs);
  }

  /** True between start() and the beginning of stop(). */
  get running(): boolean {
    return this.isRunning;
  }

  /** Updates the live secret values used to redact cron outputs, prompts, and errors. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets];
  }

  /** Updates the live config used for project facts and script timeouts. */
  updateConfig(nextConfig: AppConfig): void {
    this.config = nextConfig;
    if (this.deps.scriptTimeoutMs === undefined) {
      this.scriptTimeoutMs = nextConfig.runtime.scriptTimeoutSec * 1000;
    }
  }

  /** Registers croner jobs / interval timers and persists next_run_at for every job. Idempotent. */
  start(): void {
    if (this.isRunning) return;
    const nowSec = this.nowSec();
    const nowDate = new Date(nowSec * 1000);
    const fire = this.makeFire();
    for (const job of this.jobs) {
      this.registerJob(job, nowSec, nowDate, fire);
    }
    this.isRunning = true;
  }

  /**
   * Hot-reloads the job list (chat-ops spec §5.2). Validates the WHOLE list
   * first (on problems throws CronConfigError and changes NOTHING), then diffs
   * by id and — while running — tears down removed/updated timers and
   * registers added/updated ones. `unchanged` jobs keep their timers and
   * `next_run_at` untouched; in-flight ticks of removed jobs are left to
   * finish; `cron_state` rows are never deleted. Also works before `start()`:
   * only the definitions are swapped, `start()` registers them later.
   */
  updateJobs(jobs: CronJobDefinition[]): CronJobsUpdate {
    const problems = collectJobProblems(jobs, this.deps.defaultTimezone);
    if (problems.length > 0) {
      throw new CronConfigError(`Invalid cron configuration:\n- ${problems.join("\n- ")}`);
    }

    const oldById = new Map(this.jobs.map((job) => [job.id, job]));
    const newIds = new Set(jobs.map((job) => job.id));
    const added: string[] = [];
    const updated: string[] = [];
    const unchanged: string[] = [];
    for (const job of jobs) {
      const old = oldById.get(job.id);
      if (old === undefined) added.push(job.id);
      else if (stableStringify(old) === stableStringify(job)) unchanged.push(job.id);
      else updated.push(job.id);
    }
    const removed = this.jobs.filter((job) => !newIds.has(job.id)).map((job) => job.id);

    if (!this.isRunning) {
      // Not running: swap definitions only, a later start() registers them.
      this.replaceJobs(jobs);
      return { added, removed, updated, unchanged };
    }

    const nowSec = this.nowSec();
    const nowDate = new Date(nowSec * 1000);
    const fire = this.makeFire();
    const toRegister = new Set([...added, ...updated]);
    // Teardown first (also for updated jobs) so stale timers never double-fire.
    for (const id of [...removed, ...updated]) {
      this.unregisterJob(id);
    }
    for (const job of jobs) {
      if (toRegister.has(job.id)) this.registerJob(job, nowSec, nowDate, fire);
    }
    this.replaceJobs(jobs);
    return { added, removed, updated, unchanged };
  }

  /** Shared tick-fire callback: a rejecting tick must never surface as an unhandled rejection. */
  private makeFire(): (jobId: string) => void {
    return (jobId: string): void => {
      void this.tickJob(jobId).catch((err: unknown) => {
        this.log(this.redact(`cron job ${jobId} tick failed: ${errorMessage(err)}`));
      });
    };
  }

  /**
   * Registers ONE job's timers at `nowSec`/`nowDate` (used by start() and
   * updateJobs so semantics are identical):
   * - paused -> no timer + `next_run_at = null`;
   * - cron   -> named unref'd croner handle + persisted next run;
   * - interval -> anchored initial setTimeout, then a repeating setInterval;
   *   the anchor is the last persisted run so a restart/update never re-runs
   *   a job that just ran.
   */
  private registerJob(job: CronJobDefinition, nowSec: number, nowDate: Date, fire: (jobId: string) => void): void {
    // A paused job never runs (neither on schedule nor via tickJob; `cron
    // resume` / updateJobs re-registers it). No timer is registered;
    // next_run_at is cleared so `cron list` does not show a stale time. It
    // stays in `jobs` so listJobs() still lists it.
    if (job.paused === true) {
      this.persistNextRun(job.id, null);
      return;
    }
    if (job.cron !== undefined) {
      const handle = new Cron(
        job.cron,
        {
          name: `herald:${job.id}`,
          timezone: job.timezone ?? this.deps.defaultTimezone,
          unref: true,
        },
        () => fire(job.id),
      );
      this.activeCronJobs.set(job.id, handle);
      this.persistNextRun(job.id, dateToSecOrNull(handle.nextRun(nowDate)));
    } else {
      const intervalSec = job.intervalSec as number;
      const lastRunAt = readCronState(this.db, job.id)?.lastRunAt ?? null;
      const anchor = lastRunAt ?? nowSec;
      // A daemon restart must not re-run a job that just ran: the first fire
      // waits out the remaining (last_run_at + intervalSec - now) window.
      const delayMs = Math.max(0, (anchor + intervalSec - nowSec) * 1000);
      const timers: IntervalTimers = { initial: null, repeating: null };
      this.intervalTimers.set(job.id, timers);
      // The repeating cadence starts only once the first (possibly delayed)
      // fire happened, so a restart never produces a second early run.
      timers.initial = setTimeout(() => {
        fire(job.id);
        if (this.isRunning && timers.repeating === null) {
          const repeating = setInterval(() => fire(job.id), intervalSec * 1000);
          repeating.unref?.();
          timers.repeating = repeating;
        }
      }, delayMs);
      timers.initial.unref?.();
      this.persistNextRun(job.id, anchor + intervalSec);
    }
  }

  /**
   * Stops ONE job's croner handle / interval timers and drops its lookup
   * entries. An in-flight tick is left to finish (never aborted); the job's
   * `cron_state` row (history) is kept so re-adding the same id resumes.
   */
  private unregisterJob(jobId: string): void {
    const handle = this.activeCronJobs.get(jobId);
    if (handle !== undefined) {
      handle.stop();
      this.activeCronJobs.delete(jobId);
    }
    const timers = this.intervalTimers.get(jobId);
    if (timers !== undefined) {
      if (timers.initial !== null) clearTimeout(timers.initial);
      if (timers.repeating !== null) clearInterval(timers.repeating);
      this.intervalTimers.delete(jobId);
    }
  }

  /** Swaps the definition list and rebuilds `jobsById` / `patternHandles`. */
  private replaceJobs(jobs: CronJobDefinition[]): void {
    this.jobs = [...jobs];
    this.jobsById.clear();
    this.patternHandles.clear();
    for (const job of this.jobs) {
      this.jobsById.set(job.id, job);
      if (job.cron !== undefined) {
        // Paused + unnamed: validates the pattern/timezone and serves next-run
        // math without registering a timer or appearing in scheduledJobs.
        this.patternHandles.set(
          job.id,
          new Cron(job.cron, { timezone: job.timezone ?? this.deps.defaultTimezone, paused: true }),
        );
      }
    }
  }

  /**
   * Stops every timer, aborts in-flight runs, and waits (bounded) for their
   * tick promises to settle. Idempotent; safe to call twice.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;
    for (const handle of this.activeCronJobs.values()) {
      handle.stop();
    }
    this.activeCronJobs.clear();
    for (const timers of this.intervalTimers.values()) {
      if (timers.initial !== null) clearTimeout(timers.initial);
      if (timers.repeating !== null) clearInterval(timers.repeating);
    }
    this.intervalTimers.clear();
    for (const controller of this.runControllers.values()) {
      controller.abort();
    }
    const pending = [...this.inFlightPromises.values()].map((promise) =>
      promise.catch(() => undefined),
    );
    if (pending.length > 0) {
      await Promise.race([Promise.allSettled(pending), stopDrainDelay()]);
    }
  }

  /**
   * Manually triggers one job (also works before start(): tests, CLI). The
   * optional `now` Date overrides deps.now() for this tick.
   */
  tickJob(jobId: string, now?: Date): Promise<CronTickResult> {
    const job = this.jobsById.get(jobId);
    if (job === undefined) {
      return Promise.reject(new Error(`Unknown cron job: ${jobId}`));
    }
    if (job.paused === true) {
      return Promise.resolve({
        jobId,
        status: "skipped",
        ranAcp: false,
        lastRunAt: 0,
        nextRunAt: null,
      });
    }
    if (this.inFlight.has(jobId)) {
      return Promise.resolve({
        jobId,
        status: "skipped",
        ranAcp: false,
        lastRunAt: 0,
        nextRunAt: null,
      });
    }
    const controller = new AbortController();
    this.inFlight.add(jobId);
    this.runControllers.set(jobId, controller);
    const promise = this.runTick(job, now ?? new Date(this.nowSec() * 1000), controller)
      .then(
        (result) => {
          this.notifyFired(job, result.status, result.exitCode ?? null);
          return result;
        },
        (err: unknown) => {
          // Unexpected (db) failure: the scheduler logs it in the `catch`
          // below; the lifecycle hook still learns that the tick ended.
          this.notifyFired(job, "error", null);
          throw err;
        },
      )
      .finally(() => {
        this.inFlight.delete(jobId);
        this.runControllers.delete(jobId);
        this.inFlightPromises.delete(jobId);
      });
    this.inFlightPromises.set(jobId, promise);
    return promise;
  }

  /** Reports one finished tick to `deps.onJobFired` (never throws). */
  private notifyFired(job: CronJobDefinition, status: CronTickStatus, exitCode: number | null): void {
    const listener = this.deps.onJobFired;
    if (listener === undefined) return;
    const kind: CronJobKind =
      job.scriptCommand !== undefined ? "script" : job.monitorCommand !== undefined ? "monitor" : "prompt";
    try {
      listener({ jobId: job.id, kind, status, exitCode });
    } catch {
      // A broken listener must never break a tick.
    }
  }

  /** Lists every job with its persisted state row (or null when never run). */
  listJobs(): CronJobStatus[] {
    return this.jobs.map((job) => ({ job, state: readCronState(this.db, job.id) }));
  }

  // ----- internals -----

  private nowSec(): number {
    return Math.floor(this.nowFn());
  }

  /**
   * Computes the next-run unix seconds for a job at `nowDate`. Uses the
   * CURRENT definition when a hot reload replaced the one the tick started
   * with, so a finishing tick never persists a next run from a stale schedule.
   */
  private computeNextRunAt(job: CronJobDefinition, nowDate: Date): number | null {
    const current = this.jobsById.get(job.id) ?? job;
    if (current.cron !== undefined) {
      return dateToSecOrNull(this.patternHandles.get(job.id)?.nextRun(nowDate) ?? null);
    }
    return dateToSec(nowDate) + (current.intervalSec as number);
  }

  private persistNextRun(jobId: string, nextRunAt: number | null): void {
    this.db.run(
      `INSERT INTO cron_state (job_id, next_run_at) VALUES (?, ?)
       ON CONFLICT(job_id) DO UPDATE SET next_run_at = excluded.next_run_at`,
      [jobId, nextRunAt],
    );
  }

  /**
   * Upserts a tick result. `keepOutput` preserves the previous `last_output`
   * (unchanged ticks, all error paths) so the diff-gate can retry later.
   */
  private persistTick(
    jobId: string,
    lastRunAt: number,
    lastStatus: string,
    opts: { output?: string; keepOutput?: boolean; error: string | null; nextRunAt: number | null; exitCode?: number },
  ): void {
    const output = opts.keepOutput === true ? null : (opts.output ?? null);
    // Script jobs (chat-ops spec §4.1) also persist the exit code; when absent
    // the SQL is exactly the pre-Task-20 form, so monitor/prompt ticks never
    // touch the column.
    if (opts.exitCode !== undefined) {
      this.db.run(
        `INSERT INTO cron_state (job_id, last_run_at, last_output, last_status, last_error, next_run_at, last_exit_code)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_output = COALESCE(excluded.last_output, cron_state.last_output),
           last_status = excluded.last_status,
           last_error = excluded.last_error,
           next_run_at = excluded.next_run_at,
           last_exit_code = excluded.last_exit_code`,
        [jobId, lastRunAt, output, lastStatus, opts.error, opts.nextRunAt, opts.exitCode],
      );
      return;
    }
    this.db.run(
      `INSERT INTO cron_state (job_id, last_run_at, last_output, last_status, last_error, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         last_run_at = excluded.last_run_at,
         last_output = COALESCE(excluded.last_output, cron_state.last_output),
         last_status = excluded.last_status,
         last_error = excluded.last_error,
         next_run_at = excluded.next_run_at`,
      [jobId, lastRunAt, output, lastStatus, opts.error, opts.nextRunAt],
    );
  }

  private postChat(text: string, options?: { media?: boolean }): void {
    try {
      this.deps.chat.postSystemMessage(text, options);
    } catch (err) {
      this.log(this.redact(`cron chat post failed: ${errorMessage(err)}`));
    }
  }

  /** Redacts configured secrets for diagnostic output. */
  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  /** Core tick body. Never throws except on unexpected db failures. */
  private async runTick(
    job: CronJobDefinition,
    nowDate: Date,
    controller: AbortController,
  ): Promise<CronTickResult> {
    const jobId = job.id;
    const nowSec = dateToSec(nowDate);
    const nextRunAt = this.computeNextRunAt(job, nowDate);
    this.persistNextRun(jobId, nextRunAt);
    const previous = readCronState(this.db, jobId);

    if (job.scriptCommand !== undefined) {
      // Script job: /bin/sh -c, no ACP session ever (chat-ops spec §4.1).
      return this.runScriptTick(job, job.scriptCommand, nowSec, nextRunAt, previous ?? null, controller.signal);
    }
    if (job.monitorCommand !== undefined) {
      return this.runMonitorTick(job, job.monitorCommand, nowSec, nextRunAt, previous?.lastOutput ?? null, previous?.lastStatus ?? null, controller.signal);
    }
    // Prompt job: no command, straight to one ephemeral ACP turn. The MEDIA:
    // protocol line (spec §3.7) is appended because this job's model-authored
    // output is posted with the media option (see runAgentOutcome).
    const prompt = redactSecrets(`${(job.prompt ?? "").trim()}\n\n${MEDIA_PROTOCOL_LINE}`, this.secrets);
    // Project facts (memory-facts II spec §4.2): prompt jobs only — a script
    // job never starts a session and a monitor job's turn is unchanged (§10).
    return this.runAgentOutcome(
      jobId,
      prompt,
      nowSec,
      nextRunAt,
      { kind: "prompt" },
      controller.signal,
      this.projectFactsAppendix(job),
    );
  }

  /** Monitor job tick: command first, diff-gate second, agent last. */
  private async runMonitorTick(
    job: CronJobDefinition,
    command: string,
    nowSec: number,
    nextRunAt: number | null,
    previousOutput: string | null,
    previousStatus: string | null,
    signal: AbortSignal,
  ): Promise<CronTickResult> {
    const jobId = job.id;
    let commandResult: CronCommandResult;
    try {
      commandResult = await (this.deps.runCommand ?? defaultRunCommand)(command, {
        cwd: this.cwd,
        signal,
        timeoutMs: this.commandTimeoutMs,
      });
    } catch (err) {
      commandResult = {
        stdout: "",
        stderr: `monitor command crashed: ${errorMessage(err)}`,
        exitCode: -1,
        timedOut: false,
      };
    }
    const stdout = redactSecrets(commandResult.stdout, this.secrets);
    const stderr = redactSecrets(commandResult.stderr, this.secrets);

    // Failure: persist error, keep previous output, notice only on transition.
    if (commandResult.timedOut || commandResult.exitCode !== 0) {
      const headline = commandResult.timedOut
        ? `monitor command timed out after ${this.commandTimeoutMs} ms`
        : `monitor command failed with exit code ${commandResult.exitCode}`;
      const errorText = tailWithMarker(`${headline}\n${stderr.trim() || stdout.trim()}`.trim(), MAX_ERROR_CHARS);
      if (previousStatus !== "error") {
        this.postChat(`⚠️ cron ${jobId}: monitor command failed\n${errorText}`);
      }
      this.persistTick(jobId, nowSec, "error", { error: errorText, keepOutput: true, nextRunAt });
      return { jobId, status: "error", ranAcp: false, lastRunAt: nowSec, nextRunAt, error: errorText };
    }

    // Zero-cost path: identical stdout and a stored value -> NO agent call.
    if (previousOutput !== null && stdout === previousOutput) {
      this.persistTick(jobId, nowSec, "unchanged", { error: null, keepOutput: true, nextRunAt });
      return { jobId, status: "unchanged", ranAcp: false, lastRunAt: nowSec, nextRunAt };
    }

    // Changed output: one ephemeral ACP turn with diff context.
    const prompt = redactSecrets(
      buildMonitorPrompt(job, previousOutput, stdout, this.diffContextMaxChars),
      this.secrets,
    );
    return this.runAgentOutcome(jobId, prompt, nowSec, nextRunAt, { kind: "changed", output: stdout }, signal, "");
  }

  /**
   * The project facts appendix (memory-facts II spec §4.2) of a prompt job
   * that names a `project`: the worker/judge appendix of
   * `projects/<slug>/memory.md` in the hub home, read at session start so a
   * fact saved before the run reaches it without a restart. "" without
   * `project`, without the `homeDir`/`config` deps, for a project that is no
   * longer configured (the job keeps running; `herald doctor` warns), and for
   * a missing, unreadable or comment-only file — the session then gets exactly
   * the append it got before. `config` is the daemon-start snapshot (only
   * `cronJobs` hot-reload), so a project added while the daemon runs reaches
   * its cron jobs after the next restart — the same rule the worker follows.
   * Never throws.
   */
  private projectFactsAppendix(job: CronJobDefinition): string {
    const homeDir = this.deps.homeDir;
    const config = this.config;
    const slug = job.project;
    if (slug === undefined || homeDir === undefined || config === undefined) return "";
    if (!config.projects.some((project) => project.slug === slug)) return "";
    try {
      return renderProjectFactsAppendix(loadProjectMemory(homeDir, slug, config));
    } catch {
      return "";
    }
  }

  /**
   * Script job tick (chat-ops spec §4.1): run `/bin/sh -c <scriptCommand>`
   * with the sanitized ACP environment (cwd = hub home), store the redacted,
   * tail-bounded stdout+stderr plus the exit code, and post
   * `⚙️ cron <id> (exit <code>)` + output per the job's `deliver` mode.
   * NO ACP session is ever started; the chat post NEVER passes the media
   * option (spec §3.2: a script must not push files by printing a MEDIA:
   * path — the literal line stays in the text).
   */
  private async runScriptTick(
    job: CronJobDefinition,
    command: string,
    nowSec: number,
    nextRunAt: number | null,
    previous: CronStateRow | null,
    signal: AbortSignal,
  ): Promise<CronTickResult> {
    const jobId = job.id;
    let commandResult: CronCommandResult;
    try {
      commandResult = await (this.deps.runCommand ?? defaultRunCommand)(command, {
        cwd: this.cwd,
        signal,
        timeoutMs: this.scriptTimeoutMs,
      });
    } catch (err) {
      commandResult = {
        stdout: "",
        stderr: `script crashed: ${errorMessage(err)}`,
        exitCode: -1,
        timedOut: false,
      };
    }
    const exitCode = commandResult.exitCode;
    let combined = combineScriptOutput(commandResult.stdout, commandResult.stderr);
    if (commandResult.timedOut) {
      const marker = `… [script timed out after ${this.scriptTimeoutMs} ms]`;
      combined = combined.length > 0 ? `${combined}\n${marker}` : marker;
    }
    // Redact FIRST: truncating first could cut a secret in half and defeat
    // redaction. Then bound to the tail.
    const output = tailScriptOutput(redactSecrets(combined, this.secrets));
    const status: "ok" | "error" = commandResult.timedOut || exitCode !== 0 ? "error" : "ok";
    const error =
      commandResult.timedOut
        ? `script timed out after ${this.scriptTimeoutMs} ms`
        : exitCode !== 0
          ? `script exited with code ${exitCode}`
          : null;
    // ALWAYS store the output (also on error) so `on-change` compares real values.
    this.persistTick(jobId, nowSec, status, { output, error, nextRunAt, exitCode });

    const mode = job.deliver ?? "always";
    let delivered: boolean;
    switch (mode) {
      case "on-change":
        delivered = previous === null || previous.lastOutput !== output || previous.lastExitCode !== exitCode;
        break;
      case "non-empty":
        delivered = output.trim().length > 0;
        break;
      case "failure":
        delivered = status === "error";
        break;
      default:
        delivered = true;
    }
    let text: string | undefined;
    if (delivered) {
      text = `${buildScriptChatHeader(jobId, exitCode)}${output.length > 0 ? `\n${output}` : ""}`;
      // No second argument — never `{ media: true }` for script output.
      this.postChat(text);
    }
    return {
      jobId,
      // `on-change` suppression is the only no-delivery case that surfaces as
      // "unchanged"; the persisted last_status stays ok|error.
      status: !delivered && mode === "on-change" ? "unchanged" : status,
      ranAcp: false,
      lastRunAt: nowSec,
      nextRunAt,
      exitCode,
      output,
      delivered,
      ...(text !== undefined ? { summary: text } : {}),
      ...(status === "error" && error !== null ? { error } : {}),
    };
  }

  /**
   * Runs one ephemeral ACP turn and persists/posts/returns per its outcome.
   * `projectFacts` is the job's project facts appendix (prompt jobs only, ""
   * for monitor jobs and jobs without a project).
   */
  private async runAgentOutcome(
    jobId: string,
    prompt: string,
    nowSec: number,
    nextRunAt: number | null,
    success: { kind: "prompt" } | { kind: "changed"; output: string },
    signal: AbortSignal,
    projectFacts: string,
  ): Promise<CronTickResult> {
    const outcome = await this.runEphemeralTurn(prompt, signal, projectFacts);
    if (outcome.ok) {
      const output = success.kind === "changed" ? success.output : outcome.summary;
      const status = success.kind === "changed" ? "changed" : "ok";
      this.persistTick(jobId, nowSec, status, { output, error: null, nextRunAt });
      // Every agent-authored cron summary honours MEDIA: (spec §3.2: prompt
      // jobs AND monitor summaries are model-authored for the owner); script
      // output (Task 20) must never pass the media option.
      this.postChat(`${buildChatHeader(jobId)}\n${outcome.summary}`, { media: true });
      return { jobId, status, ranAcp: true, lastRunAt: nowSec, nextRunAt, summary: outcome.summary };
    }
    // Failure: keep the previous last_output so the next tick with the same
    // stdout retries the run instead of being judged "unchanged".
    this.persistTick(jobId, nowSec, "error", { error: outcome.error, keepOutput: true, nextRunAt });
    this.postChat(`⚠️ cron ${jobId}: run failed\n${outcome.error}`);
    return { jobId, status: "error", ranAcp: true, lastRunAt: nowSec, nextRunAt, error: outcome.error };
  }

  /**
   * One ephemeral ACP session: startSession (never loadSession), one prompt
   * with auto-denied permissions, always closeSession + close (best-effort).
   * Enforces `runTimeoutMs` via a per-run abort controller. `projectFacts`
   * (memory-facts II spec §4.2) follows the effective system prompt append,
   * composed like the worker's (`composeWorkerSystemPromptAppend`): "" adds
   * nothing, so a job without project facts sends exactly what it sent before.
   */
  private async runEphemeralTurn(prompt: string, outerSignal: AbortSignal, projectFacts: string): Promise<TurnOutcome> {
    const failure = (text: string): TurnOutcome => ({
      ok: false,
      error: tailWithMarker(redactSecrets(text, this.secrets), MAX_ERROR_CHARS),
    });

    let runner: AgentRunner;
    try {
      runner = this.deps.runnerFactory();
    } catch (err) {
      return failure(`runner factory failed: ${errorMessage(err)}`);
    }

    const runController = new AbortController();
    const forwardAbort = (): void => runController.abort();
    if (outerSignal.aborted) runController.abort();
    else outerSignal.addEventListener("abort", forwardAbort, { once: true });

    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      runController.abort();
    }, this.runTimeoutMs);
    timeoutTimer.unref?.();

    let deltas = "";
    let sessionId: string | null = null;
    const collectDelta = (event: AcpTurnEvent): void => {
      if (event.type === "text_reset") deltas = event.text;
      else if (event.type === "text_delta") deltas += event.text;
    };

    try {
      const base =
        typeof this.systemPromptAppend === "function" ? this.systemPromptAppend() : this.systemPromptAppend;
      const systemPromptAppend =
        projectFacts === "" ? base : [base, projectFacts].filter((part) => part.trim().length > 0).join("\n\n");
      sessionId = (await runner.startSession({ cwd: this.cwd, systemPromptAppend })).sessionId;
      const turnPromise = runner.sendPrompt(sessionId, prompt, {
        signal: runController.signal,
        onPermissionRequest: () => "deny", // unattended: never approve anything
        onEvent: collectDelta,
      });
      turnPromise.catch(() => {}); // never let a lost race become unhandled
      // Guard against runners that ignore the abort signal and hang forever.
      const abortPromise = new Promise<never>((_resolve, reject) => {
        runController.signal.addEventListener(
          "abort",
          () => reject(new AcpTurnError("cron run aborted", { cancelled: true })),
          { once: true },
        );
      });
      const result = await Promise.race([turnPromise, abortPromise]);
      const text = result.text.trim().length > 0 ? result.text : deltas;
      if (timedOut) return failure(`run timed out after ${this.runTimeoutMs} ms`);
      if (result.cancelled) return failure("run cancelled");
      if (isQuotaTurnText(text)) return failure(`quota exhausted: ${text.trim()}`);
      const summary = truncateWithMarker(redactSecrets(text.trim(), this.secrets), this.summaryMaxChars);
      return { ok: true, summary };
    } catch (err) {
      if (isQuotaErrorValue(err)) return failure(`quota exhausted: ${errorMessage(err)}`);
      if (timedOut) return failure(`run timed out after ${this.runTimeoutMs} ms`);
      if (err instanceof AcpError && err.cancelled) return failure("run cancelled");
      return failure(errorMessage(err));
    } finally {
      clearTimeout(timeoutTimer);
      outerSignal.removeEventListener("abort", forwardAbort);
      if (sessionId !== null) {
        try {
          await runner.closeSession(sessionId);
        } catch {
          // Best-effort close; errors swallowed.
        }
      }
      try {
        await runner.close();
      } catch {
        // Best-effort close; errors swallowed.
      }
    }
  }
}

/** Unix seconds from a Date. */
function dateToSec(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** Unix seconds from a possibly-absent next-run Date. */
function dateToSecOrNull(date: Date | null): number | null {
  return date === null ? null : dateToSec(date);
}

/** Unref'd bounded wait used by stop() so it never keeps the process alive. */
function stopDrainDelay(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, STOP_DRAIN_TIMEOUT_MS);
    timer.unref?.();
  });
}
