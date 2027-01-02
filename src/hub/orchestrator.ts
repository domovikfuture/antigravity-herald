// Unified chat orchestrator (spec section 5.5): one FIFO turn queue over a
// lazily spawned hub ACP session, a private ApprovalBroker for hub turns,
// idle reaping of the ACP process, and /new /stop /usage /tasks /skills commands.

import type { Database } from "bun:sqlite";
import type * as acp from "@agentclientprotocol/sdk";
import type { AppConfig, PreventSleepMode } from "../config";
import { parsePreventSleepArg } from "../service/sleep-inhibitor";
import { getHubState, setHubState } from "../db";
import { redactSecrets, redactSecretsDeep } from "../redact";
import {
  appendMessage,
  computeTaskMetrics,
  getTask,
  getWaveSummary,
  listTaskAttempts,
  listTaskEvents,
  listTasks,
  listWaves,
  type StoredMessage,
} from "../kanban/state";
import { formatTaskMarkdownReport, formatWaveMarkdownReport } from "../kanban/report";
import { ApprovalBroker, type ApprovalPending, type ApprovalResolveResult, type TaskActivityEvent } from "../kanban/worker";
import type { DispatcherEvent } from "../kanban/dispatcher";
import type { ApprovalScope, PermissionRuleSpec } from "../acp/permissions";
import {
  SupervisorApprovalCache,
  type SupervisorRequestInput,
  type SupervisorVerdict,
} from "../acp/supervisor";
import {
  extractAvailableModelIds,
  isAuthRequiredError,
  isGeoBlockTurnText,
  isQuotaErrorValue,
  isQuotaTurnText,
  type AcpPermissionRequest,
  type AcpToolCallInfo,
  type AcpTurnResult,
  type AgentRunner,
  type PromptBlock,
} from "../acp/runner";

export { isGeoBlockTurnText } from "../acp/runner";
import { runAgyUsage } from "../acp/usage";
import { buildHubSystemPrompt, type HubWorkflowText } from "./prompt";
import type { MemoryFiles } from "../memory";
import { formatInterval, parseInterval, type CronControl } from "../cron/manager";
import { formatSearchHit, type SearchHit, type SearchKind } from "../search";
import type { UpdateCheckResult } from "../update-check";
import type { UpgradeResult } from "../upgrade";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  type Attachment,
  buildAttachmentNotice,
  parseMediaDirectives,
  renderStoredContent,
} from "../media";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HubSource = "cli" | "telegram";
export type HubTurnSource = HubSource | "system";
export type HubApprovalPending = ApprovalPending;
export type HubCommand =
  | "new"
  | "stop"
  | "usage"
  | "status"
  | "tasks"
  | "skills"
  | "loop"
  | "search"
  | "model"
  | "intake"
  | "sleep"
  | "task"
  | "wave"
  | "update"
  | "retro"
  | "doctor";

export interface HubSessionStats {
  sessionId: string | null;
  messageCount: number;
  startedAt: number | null;
  ageSec: number | null;
  recommendReset: boolean;
}

export interface HubUpdateOutcome extends UpgradeResult {
  alreadyInProgress?: boolean;
  restartScheduled?: boolean;
  /** Invoked AFTER the restarting notice is posted and delivered to channels. */
  triggerRestart?: () => void;
}

export type HubEvent =
  | { type: "message"; message: StoredMessage; files?: string[] }
  | { type: "turn_started"; turnId: number; source: HubTurnSource }
  | { type: "turn_text_delta"; turnId: number; text: string }
  | { type: "turn_text_reset"; turnId: number; text: string }
  | { type: "turn_tool_call"; turnId: number; toolCall: AcpToolCallInfo }
  | {
      type: "turn_completed";
      turnId: number;
      text: string;
      cancelled: boolean;
      stopReason: string;
      /** Delivered files (spec §3.2); present only when the reply named valid `MEDIA:` paths. */
      files?: string[];
    }
  | { type: "turn_error"; turnId: number; message: string; isQuotaError: boolean }
  | { type: "approval_needed"; approval: HubApprovalPending }
  | {
      type: "approval_resolved";
      approvalId: string;
      allowed: boolean;
      resolvedBy: string;
      scope: ApprovalScope;
      taskId: string | null;
    }
  | { type: "task_activity"; activity: TaskActivityEvent }
  | { type: "session_reset" }
  | { type: "session_reaped" }
  | { type: "stopped"; droppedQueued: number }
  | { type: "usage"; text: string };

export type HubListener = (event: HubEvent) => void;

/** Minimal dispatcher surface consumed by the hub (KanbanDispatcher fits). */
export interface HubDispatcher {
  onEvent?: (event: DispatcherEvent) => void;
  resolveApproval(
    id: string,
    allow: boolean,
    source?: string,
    scope?: ApprovalScope,
  ): ApprovalResolveResult;
  getPendingApprovalMeta?(
    id: string,
  ): {
    reason?: string;
    supervisorReason?: string;
    suggestedRule?: PermissionRuleSpec | null;
    title?: string;
    kind?: "tool" | "question";
  } | null;
}

export interface HubDeps {
  db: Database;
  config: AppConfig;
  secrets: string[];
  /** Called LAZILY: on the first turn and again after every reap/reset/stop. */
  runnerFactory: () => AgentRunner;
  /** Hub session cwd; default process.cwd(). */
  cwd?: string;
  /** Role-scoped MCP servers attached to hub startSession/loadSession calls. */
  mcpServers?: acp.McpServer[];
  /** Binary name/path used in the system prompt's CLI examples. */
  cliBinPath?: string;
  /** User workflow texts (workflows/*.md) appended to the hub system prompt. */
  workflowTexts?: HubWorkflowText[];
  /**
   * Skills index provider (spec §6.3): evaluated on EVERY ensureSession so
   * each fresh/reloaded hub session renders the current profile-tier index.
   * Empty string -> no skills block is appended.
   */
  skillsIndex?: () => string;
  /**
   * Persona / user / memory files (chat-ops spec §7): evaluated whenever a hub
   * session is started or loaded (never on a warm turn), so a fact saved with
   * `herald memory add` reaches the next hub session without a restart.
   * Truncation warnings from the loader go to `log`.
   */
  loadMemoryFiles?: () => MemoryFiles;
  /** Diagnostic logger (memory-file truncation warnings); default no-op. */
  log?: (message: string) => void;
  /**
   * `/loop` (chat-ops spec §5.3): the daemon's `CronControl` (`mutateConfig` +
   * `scheduler.updateJobs`). Absent → `/loop` answers that it is unavailable.
   */
  cron?: CronControl;
  /**
   * `/search` (chat-ops spec §8): full-text search over tasks and chat
   * history (`searchHub` on the daemon's database); `/search facts <query>`
   * asks for the `facts` kind instead (memory-facts II spec §4.3 — the memory
   * files, `kinds: ["facts"]`). Absent → `/search` answers that it is unavailable.
   */
  search?: (query: string, options?: { limit?: number; kinds?: SearchKind[] }) => SearchHit[];
  /** Optional Kanban dispatcher; its approval_needed events are re-emitted. */
  dispatcher?: HubDispatcher;
  /** Optional persistence hook invoked when a user approves a suggested rule with scope `"always"`. */
  onPersistRule?: (rule: PermissionRuleSpec) => void | Promise<void>;
  /** Optional persistence hook for `/model <id>` (called after live ACP switch succeeds). */
  setHubModel?: (modelId: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** Optional system sleep inhibitor callbacks for `/sleep`. */
  getSleepStatus?: () => {
    mode: PreventSleepMode;
    active: boolean;
    backend: string;
    pausedForLowBattery?: boolean;
    batteryPercent?: number;
  };
  setPreventSleep?: (
    mode: PreventSleepMode,
  ) => { ok: true; active: boolean; backend: string } | { ok: false; error: string };
  /** Optional update check callback for `/update`. */
  checkUpdate?: () => Promise<UpdateCheckResult | null>;
  /** Optional safe in-daemon upgrade callback for `/update now`. */
  runUpdate?: (opts?: { force?: boolean }) => Promise<HubUpdateOutcome>;
  /** Optional hook awaited after posting the restarting notice and before triggering restart (e.g. flush Telegram queue). */
  beforeUpdateRestart?: () => Promise<void>;
  /** Optional retrospective runner for `/retro [days]` (default 7, validated 1..90). */
  runRetro?: (days: number) => Promise<string> | string;
  /** Optional lightweight non-blocking doctor summary runner for `/doctor`. */
  runDoctor?: (opts?: { force?: boolean }) => Promise<string> | string;
  /** Optional resolver for `/<skill-name>` slash invocations against the active skill catalog. */
  resolveSlashSkill?: (name: string) => {
    id: string;
    name: string;
    description: string;
    skillMd: string;
    body: string;
  } | null;
  /** Optional provider listing active skills for typo suggestions on unknown `/` commands. */
  listSlashSkills?: () => Array<{ name: string; description: string; scope: string }>;
  /** Optional usage telemetry hook called when a user runs a skill via `/<skill>`. */
  onSkillUsed?: (skillId: string) => void;
  /** Optional callback fired on real human chat input (messages and /new) to reset autonomous wake caps. */
  onHumanInput?: () => void;
  /** Optional AI supervisor used in `auto` mode for grey-zone hub permission requests. */
  supervisor?: (
    request: AcpPermissionRequest,
    context: { turnText: string; sessionId: string },
    signal: AbortSignal,
  ) => Promise<SupervisorVerdict>;
  /** Optional hook notified when the hub session is reset (`/new`) so external caches can clear it. */
  onSessionReset?: (sessionId: string) => void;
  /** Default: spawns `agy usage` with a sanitized environment. */
  runUsage?: () => Promise<string>;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Test overrides for config.runtime.*Sec. */
  timeouts?: { acpIdleTimeoutMs?: number; approvalTimeoutMs?: number };
}

export interface HandleResult {
  ok: boolean;
  messageId?: number;
  queued?: number;
  command?: HubCommand;
  text?: string;
  droppedQueued?: number;
  reason?: "empty" | "unknown_command" | "idle" | "busy" | "invalid" | "not_found" | "stopped";
}

interface QueuedTurn {
  source: HubTurnSource;
  content: string;
  /** Persisted user message id for this turn, when written by handleUserMessage/skill/intake. */
  messageId?: number;
  /** Optional expanded prompt sent to the ACP agent while `content` stays clean in chat history. */
  promptOverride?: string;
  /** Files saved on disk that travel with the message (spec §3.6). */
  attachments: Attachment[];
  /** True for autonomous system-triggered coordinator wakes (not human messages). */
  systemTriggered?: boolean;
}

interface ListenerEntry {
  listener: HubListener;
  /** When set, user `message` events from this source are not echoed back. */
  source: HubSource | null;
}

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

const SESSION_STATE_KEY = "active_acp_session_id";
const SESSION_STARTED_AT_KEY = "active_acp_session_started_at";
const SESSION_START_MSG_ID_KEY = "active_acp_session_start_msg_id";

/** Message count threshold above which `/status` suggests `/new`. */
export const HUB_SESSION_WARN_MESSAGES = 200;
/** Session age threshold (24h in seconds) above which `/status` suggests `/new`. */
export const HUB_SESSION_WARN_AGE_SEC = 24 * 3600;
/** Gentle `/new` hint appended when hub session size or age exceeds thresholds. */
export const HUB_SESSION_RESET_HINT = "consider /new to keep session load fast";

/** Formats a hub session age in seconds compactly (e.g. `45s`, `12m`, `3h 15m`, `1d 2h`). */
export function formatSessionAge(ageSec: number): string {
  const sec = Math.max(0, Math.floor(ageSec));
  if (sec < 60) return `${sec}s`;
  const totalMinutes = Math.floor(sec / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Formats the compact `Session: ...` line displayed in `/status`. */
export function formatHubSessionLine(stats: HubSessionStats): string {
  if (stats.sessionId === null && stats.messageCount === 0) {
    return "Session: 0 msgs · not started";
  }
  const msgLabel = `${stats.messageCount} ${stats.messageCount === 1 ? "msg" : "msgs"}`;
  const ageLabel = stats.ageSec !== null ? formatSessionAge(stats.ageSec) : "0s";
  const base = `Session: ${msgLabel} · ${ageLabel}`;
  return stats.recommendReset ? `${base} — ${HUB_SESSION_RESET_HINT}` : base;
}

/** The runner-level permission timeout; the orchestrator manages approval timeouts itself. */
const PERMISSION_TIMEOUT_MS = 86_400_000;

const USAGE_TAIL_CHARS = 4000;
const ERROR_TAIL_CHARS = 2000;

const GEO_BLOCK_SYSTEM_NOTICE =
  "⚠ Request blocked by region restrictions (geo-block). Check your VPN or proxy settings (e.g. HTTP_PROXY / HTTPS_PROXY or ag_proxy) and run `herald doctor` to verify connectivity.";

function formatApprovalTimeoutTarget(pending: ApprovalPending): string {
  const preview = pending.preview.replace(/\s+/g, " ").trim();
  const title = pending.title.replace(/\s+/g, " ").trim();
  const clamp = (s: string, max = 160): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
  if (preview.length > 0 && title.length > 0 && !preview.toLowerCase().includes(title.toLowerCase())) {
    return clamp(`${title}: ${preview}`);
  }
  if (preview.length > 0) return clamp(preview);
  if (title.length > 0) return clamp(title);
  return pending.approvalId;
}

function formatApprovalTimeoutDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

const TERMINAL_TASK_STATUSES = new Set(["done", "failed", "cancelled"]);

/** `/loop` usage text (chat-ops spec §5.3); also the reply to a bare `/loop`. */
export const LOOP_USAGE = [
  "/loop <interval> <text…>   run <text…> every <interval> (30s, 10m, 2h, 1d)",
  "/loop list                 show the loop jobs",
  "/loop stop <id>            remove a loop job",
  "Every run is a fresh session: the text must be self-contained.",
].join("\n");

/** Hits shown per `/search` reply (chat-ops spec §8). */
export const SEARCH_CHAT_LIMIT = 8;

/** `/search` usage text (chat-ops spec §8); also the reply to a bare `/search`. */
export const SEARCH_USAGE =
  `Usage: /search <query> — full-text search over tasks and chat history (top ${SEARCH_CHAT_LIMIT} hits); ` +
  "/search facts <query> — over user.md, memory.md and every project's facts.";

/** The `/search facts <query>` keyword: `facts` followed by whitespace and a query (case-insensitive); a bare `facts` is an ordinary query word. */
const FACTS_KEYWORD = /^facts\s+/i;

/** `<id>` part of a loop job: up to four lowercase words of the text (≤ 32 chars, whole words only), else `run`. */
export function loopSlug(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word.length > 0);
  const parts: string[] = [];
  for (const word of words.slice(0, 4)) {
    const joined = parts.join("-");
    if (joined.length + (parts.length > 0 ? 1 : 0) + word.length > 32) break;
    parts.push(word);
  }
  if (parts.length > 0) return parts.join("-");
  // No whole word fits (a single very long word): keep its head rather than lose it.
  const first = words[0];
  return first === undefined ? "run" : first.slice(0, 32);
}

/** `loop-<slug>-<n>` with the smallest n >= 1 that is not taken. */
export function nextLoopId(slug: string, taken: ReadonlySet<string>): string {
  let n = 1;
  while (taken.has(`loop-${slug}-${n}`)) n += 1;
  return `loop-${slug}-${n}`;
}

/** Everything after the command word (`"/loop 10m x"` → `"10m x"`). */
function stripCommandWord(cmd: string): string {
  return cmd.trim().replace(/^\/?\S+\s*/, "");
}

/** Runs `agy usage` (sanitized environment) and shapes its output for the chat; never throws. */
async function defaultRunUsage(): Promise<string> {
  const { stdout, stderr, code: exitCode } = await runAgyUsage();
  if (exitCode !== 0) {
    const tail = stderr.trim().slice(-USAGE_TAIL_CHARS);
    return `agy usage failed: ${tail.length > 0 ? tail : `exit code ${exitCode}`}`;
  }
  const combined = [stdout.trim(), stderr.trim()]
    .filter((part) => part.length > 0)
    .join("\n")
    .slice(-USAGE_TAIL_CHARS);
  return combined.length > 0 ? combined : "agy usage returned no output";
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const maybeTail = (err as { stderrTail?: unknown } | null)?.stderrTail;
  const tail = typeof maybeTail === "string" ? maybeTail : undefined;
  const combined = tail !== undefined && tail.length > 0 ? `${message}\n${tail}` : message;
  return combined.slice(-ERROR_TAIL_CHARS);
}

function isCancelledTurnError(err: unknown): boolean {
  const candidate = err as { cancelled?: unknown } | null;
  return err instanceof Error && candidate !== null && candidate.cancelled === true;
}

/**
 * True iff `input` is a single-line slash command handled directly by
 * `HubOrchestrator` (e.g. `/new`, `/usage`, `/model`). Unknown `/<skill>`
 * commands like `/morning-letter` return false so they are forwarded verbatim
 * to the ACP agent.
 */
export function isHubChatCommand(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\n") || trimmed.includes("\r")) {
    return false;
  }
  const name = (trimmed.slice(1).split(/\s+/)[0] ?? "").toLowerCase();
  if (name.length === 0) return false;
  if (HubOrchestrator.CHAT_COMMANDS.includes(name)) return true;
  return /^task_t_[a-z0-9_]+$/.test(name) || /^wave_[a-z0-9._-]+$/.test(name);
}

// ---------------------------------------------------------------------------
// HubOrchestrator
// ---------------------------------------------------------------------------

export class HubOrchestrator {
  private readonly db: Database;
  private secrets: string[];
  private readonly now: () => number;
  private readonly cwd: string;
  private config: AppConfig;
  private mcpServers: acp.McpServer[] | undefined;
  private acpIdleTimeoutMs: number;
  private approvalTimeoutMs: number;
  private lastAvailableModels: string[] = [];

  private readonly listeners = new Set<ListenerEntry>();
  private readonly queue: QueuedTurn[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private readonly emittedApprovals = new Set<string>();

  /** Own broker: hub approvals are stored with task_id NULL. */
  private readonly approvals: ApprovalBroker;
  /** Per-session cache for safe AI supervisor `allow` verdicts in `auto` mode. */
  private readonly supervisorCache = new SupervisorApprovalCache();

  private runner: AgentRunner | null = null;
  /** ACP session id of the in-memory warm handle (null after reap/reset). */
  private currentSessionId: string | null = null;
  /**
   * Whether the CURRENT session accepts image content blocks (spec §3.6):
   * `agentCapabilities.promptCapabilities.image === true` from the latest
   * startSession/loadSession result. Reset on /new, reap and stop so the
   * next turn re-reads it from the fresh session answer.
   */
  private sessionSupportsImages = false;
  private currentController: AbortController | null = null;
  private currentTurnText = "";
  private currentTurnSystemTriggered = false;
  private reapTimer: ReturnType<typeof setTimeout> | null = null;
  private turnCounter = 0;
  private pumping = false;
  private stopped = false;
  private inFlightUsage: Promise<HandleResult> | null = null;
  private inFlightDoctor: Promise<HandleResult> | null = null;

  constructor(private readonly deps: HubDeps) {
    this.db = deps.db;
    this.secrets = deps.secrets;
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.cwd = deps.cwd ?? process.cwd();
    this.config = deps.config;
    this.mcpServers = deps.mcpServers;
    this.acpIdleTimeoutMs =
      deps.timeouts?.acpIdleTimeoutMs ?? deps.config.runtime.acpIdleTimeoutSec * 1000;
    this.approvalTimeoutMs =
      deps.timeouts?.approvalTimeoutMs ?? deps.config.runtime.approvalTimeoutSec * 1000;
    this.approvals = new ApprovalBroker(this.db, this.secrets, this.now);
    this.approvals.onPendingChange = (list) => this.handlePendingChange(list);
    this.approvals.addResolvedListener((event) => {
      this.emittedApprovals.delete(event.approvalId);
      this.emit({
        type: "approval_resolved",
        approvalId: event.approvalId,
        allowed: event.decision === "allow",
        resolvedBy: event.source,
        scope: event.scope ?? "once",
        taskId: event.taskId,
      });
    });

    // Forward dispatcher approval_needed / approval_resolved events to hub
    // listeners (spec 5.4: every surface stays in sync) while keeping any
    // previous listener the dispatcher already had.
    const dispatcher = deps.dispatcher;
    if (dispatcher !== undefined) {
      const previous = dispatcher.onEvent;
      dispatcher.onEvent = (event: DispatcherEvent) => {
        try {
          previous?.(event);
        } catch {
          // A broken previous listener must not break the dispatcher.
        }
        if (event.type === "approval_needed") {
          this.emit({ type: "approval_needed", approval: event.approval });
        } else if (event.type === "approval_resolved") {
          this.emit({
            type: "approval_resolved",
            approvalId: event.approvalId,
            allowed: event.allowed,
            resolvedBy: event.resolvedBy,
            scope: event.scope,
            taskId: event.taskId,
          });
        } else if (event.type === "task_activity") {
          this.emit({ type: "task_activity", activity: event.activity });
        }
      };
    }
  }

  // ------------------------------------------------------------- subscription

  subscribe(listener: HubListener, options?: { source?: HubSource }): () => void {
    const entry: ListenerEntry = { listener, source: options?.source ?? null };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * The hub's own approval broker (hub approvals carry task_id NULL). The
   * daemon observes `onResolved` on it for the `approval_resolved` event hook;
   * `onPendingChange` stays owned by the orchestrator.
   */
  get approvalBroker(): ApprovalBroker {
    return this.approvals;
  }

  private emit(event: HubEvent, excludeSource?: HubSource): void {
    for (const entry of [...this.listeners]) {
      if (excludeSource !== undefined && entry.source === excludeSource) {
        continue;
      }
      if (
        event.type === "message" &&
        entry.source !== null &&
        event.message.role === "user" &&
        event.message.source === entry.source
      ) {
        continue; // no same-source echo
      }
      try {
        entry.listener(event);
      } catch {
        // A broken listener must never break the orchestrator.
      }
    }
  }

  /**
   * Swaps the orchestrator's active config (and optionally role-scoped MCP
   * servers) without disrupting any in-flight turn.
   */
  updateConfig(nextConfig: AppConfig, nextMcpServers?: acp.McpServer[]): void {
    this.config = nextConfig;
    if (nextMcpServers !== undefined) {
      this.mcpServers = nextMcpServers;
    }
    this.acpIdleTimeoutMs =
      this.deps.timeouts?.acpIdleTimeoutMs ?? nextConfig.runtime.acpIdleTimeoutSec * 1000;
    this.approvalTimeoutMs =
      this.deps.timeouts?.approvalTimeoutMs ?? nextConfig.runtime.approvalTimeoutSec * 1000;
    this.supervisorCache.clear();
    this.runner?.updateGuardrails?.(nextConfig.guardrails);
    this.runner?.updateProjectPaths?.(nextConfig.projects.flatMap((project) => project.paths));
  }

  /** Updates the live secret values used for redaction across the hub and its broker. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets];
    this.approvals.updateSecrets(this.secrets);
    this.runner?.updateSecrets?.(this.secrets);
  }

  // ------------------------------------------------------------ user messages

  /**
   * Queues one user message. `attachments` (spec §3.4) are files already saved
   * on disk by the channel; they are listed in the turn text and — for images,
   * when the agent advertises image prompts — sent as image blocks.
   */
  async handleUserMessage(
    source: HubSource,
    content: string,
    attachments?: Attachment[],
  ): Promise<HandleResult> {
    const trimmed = content.trim();
    if (trimmed.length === 0 && (attachments?.length ?? 0) === 0) return { ok: false, reason: "empty" };
    try {
      this.deps.onHumanInput?.();
    } catch {
      // Never break user message handling.
    }
    if (
      (attachments?.length ?? 0) === 0 &&
      trimmed.startsWith("/") &&
      !trimmed.includes("\n") &&
      !trimmed.includes("\r")
    ) {
      if (isHubChatCommand(trimmed)) {
        return this.handleCommand(source, trimmed);
      }
      const skillRes = this.resolveSkillCommand(source, trimmed, attachments);
      if (skillRes !== null) return skillRes;
      return this.handleCommand(source, trimmed);
    }

    const safe = redactSecrets(trimmed, this.secrets);
    const list = attachments ?? [];
    const message = appendMessage(this.db, { taskId: null, role: "user", source, content: safe, attachments: list }, this.now());
    const paths = list.length > 0 ? list.map((a) => a.path) : undefined;
    if (paths !== undefined) {
      this.emit({ type: "message", message, files: paths });
    } else {
      this.emit({ type: "message", message });
    }
    this.queue.push({ source, content: safe, messageId: message.id, attachments: list });
    const queued = this.queue.length;
    this.kickPump();
    return { ok: true, messageId: message.id, queued };
  }

  /**
   * Enqueues an autonomous, system-triggered coordinator turn on the hub
   * session WITHOUT writing a `role: "user"` message to SQLite (never
   * impersonates a human user). The assistant's reply is persisted and
   * broadcast to all surfaces as usual.
   */
  enqueueSystemTurn(prompt: string, _options?: { reason?: string }): HandleResult {
    if (this.stopped) return { ok: false, reason: "stopped" };
    const trimmed = prompt.trim();
    if (trimmed.length === 0) return { ok: false, reason: "empty" };
    const safe = redactSecrets(trimmed, this.secrets);
    this.queue.push({
      source: "system",
      content: safe,
      attachments: [],
      systemTriggered: true,
    });
    const queued = this.queue.length;
    this.kickPump();
    return { ok: true, queued };
  }

  /** True when a system-triggered coordinator wake turn is running or waiting in the queue. */
  get hasPendingSystemTurn(): boolean {
    if (this.currentTurnSystemTriggered) return true;
    return this.queue.some((item) => item.systemTriggered === true);
  }

  /**
   * Emits an already-persisted message to hub listeners without writing a
   * second row to SQLite.
   */
  publishMessage(message: StoredMessage, excludeSource?: HubSource): void {
    this.emit({ type: "message", message }, excludeSource);
  }

  /**
   * Persists an operational/system notice with `role: "system"`. `media: true`
   * (spec §3.2) honours `MEDIA:` directives — ONLY for cron prompt-job output;
   * script output, `herald send` and task notices must call without it.
   */
  postSystemMessage(text: string, options?: { media?: boolean; excludeSource?: HubSource }): StoredMessage {
    const safe = redactSecrets(text, this.secrets);
    const { text: body, files } =
      options?.media === true
        ? parseMediaDirectives(safe, { maxBytes: this.config.telegram.maxAttachmentBytes })
        : { text: safe, files: [] };
    const message = appendMessage(
      this.db,
      { taskId: null, role: "system", source: "system", content: renderStoredContent(body, files), attachments: [] },
      this.now(),
    );
    if (files.length > 0) {
      this.emit({ type: "message", message, files }, options?.excludeSource);
    } else {
      this.emit({ type: "message", message }, options?.excludeSource);
    }
    return message;
  }

  // ---------------------------------------------------------------- approvals

  resolveApproval(
    approvalId: string,
    allow: boolean,
    responderSource: string = "cli",
    scope: ApprovalScope = "once",
  ): ApprovalResolveResult {
    const own = this.approvals.resolve(approvalId, allow, responderSource, scope);
    if (own.ok && allow && (scope === "session" || scope === "always") && own.suggestedRule) {
      this.runner?.addSessionRule?.(own.suggestedRule);
      if (scope === "always" && own.suggestedRule.sessionOnly !== true && this.deps.onPersistRule !== undefined) {
        try {
          const maybePromise = this.deps.onPersistRule(own.suggestedRule);
          if (maybePromise !== undefined && typeof (maybePromise as Promise<void>).catch === "function") {
            void (maybePromise as Promise<void>).catch(() => {
              // Persistence failure must not break the already-approved decision.
            });
          }
        } catch {
          // Persistence failure must not break the already-approved decision.
        }
      }
    }
    if (own.reason === "not_found" && this.deps.dispatcher !== undefined) {
      return this.deps.dispatcher.resolveApproval(approvalId, allow, responderSource, scope);
    }
    return own;
  }

  /** Returns in-memory approval metadata (`reason`, `supervisorReason`, `suggestedRule`) from own broker or dispatcher. */
  getPendingApprovalMeta(
    approvalId: string,
  ): {
    reason?: string;
    supervisorReason?: string;
    suggestedRule?: PermissionRuleSpec | null;
    title?: string;
    kind?: "tool" | "question";
  } | null {
    return (
      this.approvals.getPendingMeta(approvalId) ??
      this.deps.dispatcher?.getPendingApprovalMeta?.(approvalId) ??
      null
    );
  }

  private handlePendingChange(list: ApprovalPending[]): void {
    for (const pending of list) {
      if (this.emittedApprovals.has(pending.approvalId)) continue;
      this.emittedApprovals.add(pending.approvalId);
      this.emit({ type: "approval_needed", approval: pending });
    }
  }

  private effectiveSupervisorModel(): string | undefined {
    return (
      this.config.guardrails.supervisor.model ||
      this.config.models.reflector ||
      this.config.models.curator ||
      this.config.models.hub ||
      this.config.models.judge ||
      undefined
    );
  }

  private buildSupervisorCacheRequest(
    sessionId: string,
    request: AcpPermissionRequest,
  ): SupervisorRequestInput {
    return {
      taskId: "hub",
      taskTitle: "hub",
      taskBody: "",
      projectSlug: "hub",
      sessionId,
      toolTitle: request.title,
      toolKind: request.kind,
      reason: request.reason,
      preview: request.preview,
    };
  }

  /**
   * The hub turn's onPermissionRequest: in `auto` mode, consult the read-only
   * AI supervisor first for eligible grey-zone requests (with abort propagation
   * and per-session `allow` cache); otherwise register, announce, and await a
   * human decision.
   */
  private async handlePermissionRequest(
    sessionId: string,
    request: AcpPermissionRequest,
    onTimeout?: (pending: ApprovalPending) => void,
  ): Promise<"allow" | "deny"> {
    const turnSignal = this.currentController?.signal;
    if (request.signal.aborted || turnSignal?.aborted) return "deny";

    let safeReason = redactSecrets(request.reason, this.secrets);
    let supervisorReason: string | undefined;

    if (request.supervisorEligible === true && this.deps.supervisor !== undefined) {
      const cacheSessionId = request.sessionId || sessionId;
      const supervisorModel = this.effectiveSupervisorModel();
      const cacheRequest = this.buildSupervisorCacheRequest(cacheSessionId, request);
      const cached = this.supervisorCache.get(cacheSessionId, cacheRequest, supervisorModel);
      if (cached !== null) {
        this.deps.log?.(
          redactSecrets(`hub supervisor cached allow: ${request.title} (${cached.reason})`, this.secrets),
        );
        return "allow";
      }

      const supervisorAbort = new AbortController();
      const abortSupervisor = (): void => supervisorAbort.abort();
      if (request.signal.aborted || turnSignal?.aborted) {
        supervisorAbort.abort();
      } else {
        request.signal.addEventListener("abort", abortSupervisor, { once: true });
        turnSignal?.addEventListener("abort", abortSupervisor, { once: true });
      }

      let verdict: SupervisorVerdict;
      try {
        verdict = await this.deps.supervisor(
          request,
          { turnText: this.currentTurnText, sessionId: cacheSessionId },
          supervisorAbort.signal,
        );
      } catch (err) {
        verdict = {
          decision: "escalate",
          reason: `Supervisor error (${describeError(err)})`,
        };
      } finally {
        request.signal.removeEventListener("abort", abortSupervisor);
        turnSignal?.removeEventListener("abort", abortSupervisor);
      }

      if (request.signal.aborted || turnSignal?.aborted) return "deny";

      const safeVerdictReason = redactSecrets(verdict.reason, this.secrets);
      const safeTitle = redactSecrets(request.title, this.secrets);
      if (verdict.decision === "allow") {
        this.supervisorCache.set(
          cacheSessionId,
          cacheRequest,
          { decision: "allow", reason: safeVerdictReason },
          supervisorModel,
        );
        this.deps.log?.(`hub supervisor allow: ${safeTitle} (${safeVerdictReason})`);
        return "allow";
      }
      if (verdict.decision === "deny") {
        this.deps.log?.(`hub supervisor deny: ${safeTitle} (${safeVerdictReason})`);
        return "deny";
      }
      this.deps.log?.(`hub supervisor escalate: ${safeTitle} (${safeVerdictReason})`);
      supervisorReason = safeVerdictReason;
      safeReason = `Escalated by hub (${safeVerdictReason})${safeReason ? ` · ${safeReason}` : ""}`;
    }

    const pending = this.approvals.register({
      taskId: null,
      acpSessionId: sessionId,
      toolCallId: request.toolCallId,
      title: request.title,
      kind: request.kind,
      preview: redactSecrets(request.preview, this.secrets),
      reason: safeReason,
      ...(supervisorReason !== undefined ? { supervisorReason } : {}),
      suggestedRule: request.suggestedRule ?? null,
      signal: request.signal,
    });
    return this.approvals.waitDecision(pending.approvalId, this.approvalTimeoutMs, () => {
      onTimeout?.(pending);
    });
  }

  // ------------------------------------------------------------------- status

  get activeSessionId(): string | null {
    return getHubState(this.db, SESSION_STATE_KEY);
  }

  /** Returns message count and age telemetry for the current hub session. */
  getSessionStats(): HubSessionStats {
    const sessionId = getHubState(this.db, SESSION_STATE_KEY);
    const rawStartMsgId = getHubState(this.db, SESSION_START_MSG_ID_KEY);
    const parsedStartMsgId = rawStartMsgId !== null ? Number.parseInt(rawStartMsgId, 10) : 0;
    const startMsgId = Number.isFinite(parsedStartMsgId) && parsedStartMsgId > 0 ? parsedStartMsgId : 0;

    const row = this.db
      .query<{ count: number; first_at: number | null }, [number]>(
        "SELECT COUNT(*) AS count, MIN(created_at) AS first_at FROM messages WHERE task_id IS NULL AND role IN ('user', 'assistant') AND id > ?",
      )
      .get(startMsgId);
    const messageCount = row?.count ?? 0;

    const rawStartedAt = getHubState(this.db, SESSION_STARTED_AT_KEY);
    const parsedStartedAt = rawStartedAt !== null ? Number.parseInt(rawStartedAt, 10) : Number.NaN;
    let startedAt: number | null =
      Number.isFinite(parsedStartedAt) && parsedStartedAt > 0 ? parsedStartedAt : null;
    if (startedAt === null && (sessionId !== null || messageCount > 0)) {
      startedAt = typeof row?.first_at === "number" && row.first_at > 0 ? row.first_at : null;
    }

    const ageSec = startedAt !== null ? Math.max(0, Math.floor(this.now() - startedAt)) : null;
    const recommendReset =
      messageCount > HUB_SESSION_WARN_MESSAGES ||
      (ageSec !== null && ageSec > HUB_SESSION_WARN_AGE_SEC);

    return {
      sessionId,
      messageCount,
      startedAt,
      ageSec,
      recommendReset,
    };
  }

  private latestMessageId(): number {
    const row = this.db.query<{ max_id: number | null }, []>("SELECT MAX(id) AS max_id FROM messages").get();
    return typeof row?.max_id === "number" && row.max_id > 0 ? row.max_id : 0;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  get busy(): boolean {
    return this.pumping;
  }

  /** Resolves once no turn is in flight and the queue is empty. */
  async idle(): Promise<void> {
    if (!this.pumping && this.queue.length === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  // -------------------------------------------------------------------- queue

  /** Defers the pump to a microtask so synchronous enqueue bursts keep their FIFO positions. */
  private kickPump(): void {
    if (this.pumping || this.stopped) return;
    queueMicrotask(() => {
      void this.pumpLoop();
    });
  }

  private async pumpLoop(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const item = this.queue.shift();
        if (item === undefined) break;
        try {
          await this.runTurn(item);
        } catch {
          // One failing turn must never break the queue (belt and braces).
        }
      }
    } finally {
      this.pumping = false;
      this.flushIdleWaiters();
      if (!this.stopped && this.queue.length === 0) this.armReap();
    }
  }

  private flushIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  // -------------------------------------------------------------------- turns

  private async runTurn(item: QueuedTurn): Promise<void> {
    this.clearReapTimer();
    const turnId = ++this.turnCounter;
    this.emit({ type: "turn_started", turnId, source: item.source });
    const controller = new AbortController();
    this.currentController = controller;
    this.currentTurnText = item.content;
    this.currentTurnSystemTriggered = item.systemTriggered === true;
    const deltas: string[] = [];

    let runner: AgentRunner;
    let sessionId: string;
    try {
      const session = await this.ensureSession(item.messageId);
      runner = session.runner;
      sessionId = session.sessionId;
    } catch (err) {
      this.currentController = null;
      this.currentTurnText = "";
      this.currentTurnSystemTriggered = false;
      this.handleTurnError(turnId, err);
      return;
    }

    const timedOutApprovals: ApprovalPending[] = [];
    try {
      const result = await runner.sendPrompt(sessionId, this.buildTurnPrompt(item), {
        signal: controller.signal,
        permissionTimeoutMs: PERMISSION_TIMEOUT_MS,
        onEvent: (event) => {
          if (event.type === "text_reset") {
            const text = redactSecrets(event.text, this.secrets);
            deltas.length = 0;
            if (text.length > 0) deltas.push(text);
            this.emit({ type: "turn_text_reset", turnId, text });
          } else if (event.type === "text_delta") {
            const text = redactSecrets(event.text, this.secrets);
            deltas.push(text);
            this.emit({ type: "turn_text_delta", turnId, text });
          } else if (event.type === "tool_call") {
            this.emit({ type: "turn_tool_call", turnId, toolCall: this.redactToolCall(event.toolCall) });
          }
        },
        onPermissionRequest: (request) =>
          this.handlePermissionRequest(sessionId, request, (pending) => {
            timedOutApprovals.push(pending);
            if (!this.stopped) {
              const target = formatApprovalTimeoutTarget(pending);
              const duration = formatApprovalTimeoutDuration(this.approvalTimeoutMs);
              this.postSystemMessage(
                `⏱ Approval timed out (${duration}) for "${target}" — request denied automatically.`,
              );
            }
          }),
      });
      this.finishTurn(turnId, result, deltas, timedOutApprovals);
    } catch (err) {
      if (controller.signal.aborted || isCancelledTurnError(err)) {
        this.emit({
          type: "turn_completed",
          turnId,
          text: redactSecrets(deltas.join(""), this.secrets),
          cancelled: true,
          stopReason: "cancelled",
        });
      } else {
        this.handleTurnError(turnId, err);
      }
    } finally {
      this.currentController = null;
      this.currentTurnText = "";
      this.currentTurnSystemTriggered = false;
    }
  }

  /**
   * Builds the turn prompt (spec §3.6). Without attachments this is the plain
   * content string (byte-identical to the pre-media behaviour). With
   * attachments the text block lists every saved file, and one image block
   * per image attachment is appended ONLY when the session advertised
   * `promptCapabilities.image` — documents always stay in the text.
   */
  private buildTurnPrompt(item: QueuedTurn): string | PromptBlock[] {
    const baseText = item.promptOverride ?? item.content;
    if (item.attachments.length === 0) return baseText;
    const notice = buildAttachmentNotice(item.attachments);
    const turnText = baseText.length > 0 ? `${baseText}\n\n${notice}` : notice;
    const blocks: PromptBlock[] = [{ type: "text", text: turnText }];
    if (this.sessionSupportsImages) {
      for (const attachment of item.attachments) {
        if (attachment.kind === "image") blocks.push({ type: "image", path: attachment.path });
      }
    }
    return blocks;
  }

  private finishTurn(
    turnId: number,
    result: AcpTurnResult,
    deltas: string[],
    timedOutApprovals: ApprovalPending[] = [],
  ): void {
    const finalText = result.text.length > 0 ? result.text : deltas.join("");
    const safeText = redactSecrets(finalText, this.secrets);
    if (!result.cancelled && isQuotaTurnText(finalText)) {
      this.emit({ type: "turn_error", turnId, message: safeText, isQuotaError: true });
      this.postSystemMessage("Quota exhausted; try again later");
      return;
    }
    if (!result.cancelled && isGeoBlockTurnText(finalText)) {
      this.emit({ type: "turn_error", turnId, message: safeText, isQuotaError: false });
      this.postSystemMessage(GEO_BLOCK_SYSTEM_NOTICE);
      return;
    }
    if (result.cancelled) {
      this.emit({ type: "turn_completed", turnId, text: safeText, cancelled: true, stopReason: result.stopReason });
      return;
    }
    // MEDIA: directives are honoured ONLY for the model-authored assistant
    // final (spec §3.2). The persisted content keeps `📎 /abs/path` lines.
    const maxAttachmentBytes = this.config.telegram.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    const { text: body, files } = parseMediaDirectives(safeText, { maxBytes: maxAttachmentBytes });
    const content = renderStoredContent(body, files);
    if (content.trim().length === 0 && files.length === 0) {
      if (timedOutApprovals.length === 0) {
        const reason =
          result.stopReason.trim().length > 0 && result.stopReason !== "end_turn"
            ? ` (${result.stopReason})`
            : "";
        this.postSystemMessage(`⚠ Agent finished the turn without a response${reason}.`);
      }
      this.emit({ type: "turn_completed", turnId, text: "", cancelled: false, stopReason: result.stopReason });
      return;
    }
    const message = appendMessage(
      this.db,
      { taskId: null, role: "assistant", source: "system", content },
      this.now(),
    );
    const carried = files.length > 0 ? files : undefined;
    if (carried !== undefined) {
      this.emit({ type: "message", message, files: carried });
      this.emit({
        type: "turn_completed",
        turnId,
        text: content,
        cancelled: false,
        stopReason: result.stopReason,
        files: carried,
      });
    } else {
      this.emit({ type: "message", message });
      this.emit({ type: "turn_completed", turnId, text: content, cancelled: false, stopReason: result.stopReason });
    }
  }

  private handleTurnError(turnId: number, err: unknown): void {
    if (isQuotaErrorValue(err)) {
      this.emit({ type: "turn_error", turnId, message: "Quota exhausted", isQuotaError: true });
      this.postSystemMessage("Quota exhausted; try again later");
      return;
    }
    if (isAuthRequiredError(err)) {
      const message = redactSecrets(describeError(err), this.secrets);
      this.emit({ type: "turn_error", turnId, message, isQuotaError: false });
      this.postSystemMessage(
        "ACP authentication required. Run `agy login`, then send /new to start a fresh hub session.",
      );
      return;
    }
    const message = redactSecrets(describeError(err), this.secrets);
    if (isGeoBlockTurnText(message)) {
      this.emit({ type: "turn_error", turnId, message, isQuotaError: false });
      this.postSystemMessage(GEO_BLOCK_SYSTEM_NOTICE);
      return;
    }
    this.emit({ type: "turn_error", turnId, message, isQuotaError: false });
    this.postSystemMessage(`Turn failed: ${message}`);
  }

  /** Best-effort redaction of a streamed tool call for hub events. */
  private redactToolCall(toolCall: AcpToolCallInfo): AcpToolCallInfo {
    return {
      ...toolCall,
      title: typeof toolCall.title === "string" ? redactSecrets(toolCall.title, this.secrets) : toolCall.title,
      paths: toolCall.paths.map((path) => redactSecrets(path, this.secrets)),
      rawInput: redactSecretsDeep(toolCall.rawInput, this.secrets),
    };
  }

  // ----------------------------------------------------------------- sessions

  /**
   * Persona / user / memory texts for the hub prompt (chat-ops spec §7), or
   * undefined without a loader. Every truncation the loader reports is
   * written to the daemon log once per session start.
   */
  private loadMemoryFilesForPrompt(): MemoryFiles | undefined {
    if (this.deps.loadMemoryFiles === undefined) return undefined;
    const memory = this.deps.loadMemoryFiles();
    for (const warning of memory.warnings) this.deps.log?.(`memory file truncated: ${warning}`);
    return memory;
  }

  /**
   * Ensures a runner + session for the next turn:
   * - warm in-memory handle -> reuse without any runner calls;
   * - persisted id (after reap/restart) -> loadSession on a fresh runner;
   * - nothing -> startSession and persist the id.
   */
  private async ensureSession(triggerMessageId?: number): Promise<{ runner: AgentRunner; sessionId: string }> {
    let runner = this.runner;
    if (runner === null) {
      runner = this.deps.runnerFactory();
      this.runner = runner;
    }
    const saved = getHubState(this.db, SESSION_STATE_KEY);
    if (this.currentSessionId !== null && saved === this.currentSessionId) {
      return { runner, sessionId: this.currentSessionId };
    }
    // Built only for a session that is about to start or load: the skills
    // index and the memory files are read from disk here, so each new hub
    // session sees their current state and a warm turn costs no file reads.
    const memory = this.loadMemoryFilesForPrompt();
    const systemPromptAppend = buildHubSystemPrompt(this.config, this.deps.cliBinPath ?? "herald", {
      workflowTexts: this.deps.workflowTexts,
      skillsIndex: this.deps.skillsIndex?.(),
      memory,
    });
    const mcpOpt = this.mcpServers !== undefined ? { mcpServers: this.mcpServers } : {};
    if (saved !== null) {
      try {
        const loaded = await runner.loadSession(saved, this.cwd, { systemPromptAppend, ...mcpOpt });
        this.sessionSupportsImages = loaded.agentCapabilities.promptCapabilities?.image === true;
        this.cacheAvailableModels(loaded.models);
        if (getHubState(this.db, SESSION_STARTED_AT_KEY) === null) {
          const stats = this.getSessionStats();
          setHubState(this.db, SESSION_STARTED_AT_KEY, String(stats.startedAt ?? this.now()));
        }
        this.currentSessionId = saved;
        return { runner, sessionId: saved };
      } catch {
        // Stale or unloadable session: fall through to a fresh session.
      }
    }
    const started = await runner.startSession({
      cwd: this.cwd,
      systemPromptAppend,
      additionalDirectories: this.config.projects.flatMap((project) => project.paths),
      ...mcpOpt,
    });
    this.sessionSupportsImages = started.agentCapabilities.promptCapabilities?.image === true;
    this.cacheAvailableModels(started.models);
    setHubState(this.db, SESSION_STATE_KEY, redactSecrets(started.sessionId, this.secrets));
    setHubState(this.db, SESSION_STARTED_AT_KEY, String(this.now()));
    if (saved !== null) {
      // Replaced an unloadable stale session: count messages starting from this turn.
      const baseline =
        triggerMessageId !== undefined ? Math.max(0, triggerMessageId - 1) : this.latestMessageId();
      setHubState(this.db, SESSION_START_MSG_ID_KEY, String(baseline));
    }
    this.currentSessionId = started.sessionId;
    return { runner, sessionId: started.sessionId };
  }

  private cacheAvailableModels(models: unknown): void {
    const ids = extractAvailableModelIds(models);
    if (ids.length > 0) {
      this.lastAvailableModels = ids;
    }
  }

  /** Returns the most recently advertised ACP available model IDs. */
  getAvailableModels(): string[] {
    return [...this.lastAvailableModels];
  }

  /**
   * Switches the live hub session model (when warm and idle) and updates the
   * in-memory config. Returns applied=false when no session is currently warm
   * so callers can still persist the default for the next session.
   */
  async applyLiveHubModel(modelId: string): Promise<{ ok: boolean; applied: boolean; reason?: string }> {
    const trimmed = modelId.trim();
    if (this.pumping) {
      return { ok: false, applied: false, reason: "hub_busy" };
    }
    const runner = this.runner;
    const sessionId = this.currentSessionId;
    if (runner !== null && sessionId !== null && trimmed.length > 0 && runner.setModel !== undefined) {
      const res = await runner.setModel(sessionId, trimmed);
      if (res !== undefined && !res.applied) {
        return { ok: true, applied: false, reason: res.reason ?? "not_supported" };
      }
      this.config = { ...this.config, models: { ...this.config.models, hub: trimmed } };
      return { ok: true, applied: true };
    }
    this.config = { ...this.config, models: { ...this.config.models, hub: trimmed } };
    return { ok: true, applied: false, reason: trimmed.length === 0 ? "reset_to_default" : "cold_session" };
  }

  // --------------------------------------------------------------- idle reap

  private armReap(): void {
    this.clearReapTimer();
    if (this.stopped || this.runner === null) return;
    const timer = setTimeout(() => {
      this.reapTimer = null;
      void this.reapNow();
    }, this.acpIdleTimeoutMs);
    timer.unref?.(); // never keep the process alive just for the reaper
    this.reapTimer = timer;
  }

  private clearReapTimer(): void {
    if (this.reapTimer !== null) {
      clearTimeout(this.reapTimer);
      this.reapTimer = null;
    }
  }

  /** Closes the warm ACP process but KEEPS active_acp_session_id for session/load. */
  private async reapNow(): Promise<void> {
    const runner = this.runner;
    this.runner = null;
    this.currentSessionId = null;
    // A reaped session is re-loaded on the next turn, which re-reads the
    // capability from the fresh loadSession result (spec §3.6).
    this.sessionSupportsImages = false;
    if (runner !== null) {
      try {
        await runner.close();
      } catch {
        // Best-effort close.
      }
    }
    this.emit({ type: "session_reaped" });
  }

  // ----------------------------------------------------------------- commands

  /**
   * Slash commands handled here (without the leading "/"). Keep in sync with
   * the switch in handleCommand; exported so the README test derives the
   * documented list from the implementation.
   */
  static readonly CHAT_COMMANDS: readonly string[] = [
    "new",
    "stop",
    "usage",
    "status",
    "tasks",
    "skills",
    "loop",
    "search",
    "model",
    "intake",
    "sleep",
    "task",
    "wave",
    "update",
    "retro",
    "doctor",
  ];

  private suggestClosestSlashTarget(name: string): string | null {
    const needle = name.toLowerCase();
    if (needle.length === 0) return null;
    const skills = this.deps.listSlashSkills?.() ?? [];
    const candidates = skills.map((s) => s.name).filter((n) => n.length > 0);
    if (candidates.length === 0) return null;
    const prefix = candidates.find((c) => c.toLowerCase().startsWith(needle) || needle.startsWith(c.toLowerCase()));
    if (prefix !== undefined) return prefix;
    const needleParts = needle.split("-").filter((p) => p.length > 0);
    let best: string | null = null;
    let bestScore = 0;
    for (const c of candidates) {
      const lower = c.toLowerCase();
      if (lower.includes(needle) || needle.includes(lower)) return c;
      const parts = lower.split("-").filter((p) => p.length > 0);
      let score = 0;
      for (const p of needleParts) {
        if (parts.some((cp) => cp === p || cp.startsWith(p) || p.startsWith(cp))) score += p.length;
      }
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return bestScore >= 3 ? best : null;
  }

  private resolveSkillCommand(
    source: HubSource,
    raw: string,
    attachments?: Attachment[],
  ): HandleResult | null {
    if (this.deps.resolveSlashSkill === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("/")) return null;
    const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    if (match === null) return null;
    const name = match[1]!;
    const args = (match[2] ?? "").trim();
    const skill = this.deps.resolveSlashSkill(name);
    if (skill === null) return null;
    try {
      this.deps.onSkillUsed?.(skill.id);
    } catch {
      // Usage telemetry is best-effort.
    }
    const safeDisplay = redactSecrets(trimmed, this.secrets);
    const promptBody = [
      `Run skill "${skill.name}" (from ${skill.skillMd}).`,
      "",
      "Follow its instructions carefully:",
      `<skill name="${skill.name}">`,
      skill.body,
      "</skill>",
      ...(args.length > 0 ? ["", `User arguments: ${args}`] : []),
    ].join("\n");
    const safePrompt = redactSecrets(promptBody, this.secrets);
    const list = attachments ?? [];
    const message = appendMessage(
      this.db,
      { taskId: null, role: "user", source, content: safeDisplay, attachments: list },
      this.now(),
    );
    const paths = list.length > 0 ? list.map((a) => a.path) : undefined;
    if (paths !== undefined) {
      this.emit({ type: "message", message, files: paths });
    } else {
      this.emit({ type: "message", message });
    }
    this.queue.push({ source, content: safeDisplay, messageId: message.id, promptOverride: safePrompt, attachments: list });
    const queued = this.queue.length;
    this.kickPump();
    return { ok: true, messageId: message.id, queued };
  }

  async handleCommand(source: HubSource, cmd: string): Promise<HandleResult> {
    const rawName = cmd.trim().replace(/^\//, "").split(/\s+/)[0] ?? "";
    const name = rawName.toLowerCase();
    const taskDeepLink = /^task_(t_[A-Za-z0-9_]+)$/i.exec(rawName);
    if (taskDeepLink !== null) {
      return this.commandTask(`/task ${taskDeepLink[1]!}`);
    }
    const waveDeepLink = /^wave_([A-Za-z0-9._-]+)$/i.exec(rawName);
    if (waveDeepLink !== null) {
      return this.commandWave(`/wave ${waveDeepLink[1]!}`);
    }
    switch (name) {
      case "new":
        return this.commandNew();
      case "stop":
        return this.commandStop();
      case "usage":
        return this.commandUsage();
      case "status":
        return this.commandStatus();
      case "tasks":
        return this.commandTasks();
      case "task":
        return this.commandTask(cmd);
      case "wave":
        return this.commandWave(cmd);
      case "skills":
        return this.commandSkills();
      case "loop":
        return this.commandLoop(cmd);
      case "search":
        return this.commandSearch(cmd);
      case "model":
        return this.commandModel(cmd);
      case "intake":
        return this.commandIntake(source, cmd);
      case "sleep":
        return this.commandSleep(cmd);
      case "update":
        return this.commandUpdate(cmd);
      case "retro":
        return this.commandRetro(cmd);
      case "doctor":
        return this.commandDoctor(cmd);
      default: {
        const skillRes = this.resolveSkillCommand(source, cmd);
        if (skillRes !== null) return skillRes;
        const suggestion = this.suggestClosestSlashTarget(name);
        const base = `Unknown command: ${name}. Known: ${HubOrchestrator.CHAT_COMMANDS.map((c) => `/${c}`).join(", ")}`;
        this.postSystemMessage(suggestion !== null ? `${base}\nDid you mean /${suggestion}?` : base);
        return { ok: false, reason: "unknown_command" };
      }
    }
  }

  private commandIntake(source: HubSource, cmd: string): HandleResult {
    const goal = cmd.trim().replace(/^\/intake\b/i, "").trim();
    if (goal.length === 0) {
      this.postSystemMessage('Usage: /intake <goal or feature request>');
      return { ok: false, reason: "invalid" };
    }
    const safeDisplay = redactSecrets(`/intake ${goal}`, this.secrets);
    const promptOverride = [
      `Plan a structured delivery wave for this goal: ${goal}`,
      "",
      "Rules:",
      "1. Do NOT create tasks yet (follow plan-before-queue).",
      "2. Decompose the goal into concrete, minimal tasks across configured projects (or --project general for non-git operational work).",
      "3. For each task, specify: key, projectSlug, title, workflow (gated|single-pass), complexity (normal|complex), and dependsOn keys.",
      "4. Output a concise proposed plan plus the exact JSON spec ready for `herald wave create --id <wave-id> --file -`, and ask the user to confirm before queuing.",
    ].join("\n");
    const message = appendMessage(
      this.db,
      { taskId: null, role: "user", source, content: safeDisplay, attachments: [] },
      this.now(),
    );
    this.emit({ type: "message", message });
    this.queue.push({ source, content: safeDisplay, messageId: message.id, promptOverride, attachments: [] });
    const queued = this.queue.length;
    this.kickPump();
    return { ok: true, messageId: message.id, queued };
  }

  private commandSleep(cmd: string): HandleResult {
    const arg = stripCommandWord(cmd).trim();
    if (arg.length === 0) {
      const status = this.deps.getSleepStatus?.() ?? {
        mode: this.config.runtime.preventSleep,
        active: false,
        backend: "none",
      };
      const stateText = status.pausedForLowBattery
        ? ` (paused: low battery${status.batteryPercent !== undefined ? ` ${status.batteryPercent}%` : ""})`
        : status.active
          ? ` (active via ${status.backend})`
          : " (idle)";
      this.postSystemMessage(
        `Sleep prevention: ${status.mode}${stateText} · usage: /sleep off|while-busy|always`,
      );
      return { ok: true, command: "sleep" };
    }
    const mode = parsePreventSleepArg(arg);
    if (mode === null) {
      this.postSystemMessage(
        `Invalid sleep mode "${arg}". Expected: off, while-busy, or always (aliases: on, busy).`,
      );
      return { ok: false, command: "sleep", reason: "invalid" };
    }
    if (!this.deps.setPreventSleep) {
      this.postSystemMessage("Sleep prevention control is unavailable in this session.");
      return { ok: false, command: "sleep", reason: "invalid" };
    }
    const res = this.deps.setPreventSleep(mode);
    if (!res.ok) {
      this.postSystemMessage(`Failed to set sleep prevention: ${redactSecrets(res.error, this.secrets)}`);
      return { ok: false, command: "sleep", reason: "invalid" };
    }
    this.postSystemMessage(
      `✓ Sleep prevention set to ${mode}${res.active ? ` (Mac/Linux sleep inhibited via ${res.backend})` : " (system can sleep when idle)"}`,
    );
    return { ok: true, command: "sleep" };
  }

  private async commandUpdate(cmd: string): Promise<HandleResult> {
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined
        ? { ok, command: "update", text: safe }
        : { ok, command: "update", text: safe, reason };
    };

    const rest = stripCommandWord(cmd).trim();
    const sub = rest.toLowerCase();

    if (sub.length === 0 || sub === "check") {
      if (!this.deps.checkUpdate) {
        return reply("Update check is unavailable in this session.", false, "invalid");
      }
      let check: UpdateCheckResult | null;
      try {
        check = await this.deps.checkUpdate();
      } catch (err) {
        return reply(`⚠️ Update check failed: ${describeError(err)}`, false, "invalid");
      }
      if (check === null) {
        return reply("⚠️ Could not reach npm registry to check for updates.", false, "invalid");
      }
      if (!check.updateAvailable) {
        return reply(`✅ Herald is up to date (v${check.current})`, true);
      }
      return reply(
        `⬆️ Update available: v${check.current} -> v${check.latest}\nRun /update now to install and restart.`,
        true,
      );
    }

    if (sub === "now" || sub === "install" || sub === "now --force") {
      if (!this.deps.runUpdate) {
        return reply("Self-update is unavailable in this session.", false, "invalid");
      }
      const force = sub === "now --force";
      let outcome: HubUpdateOutcome;
      try {
        outcome = await this.deps.runUpdate({ force });
      } catch (err) {
        return reply(`⚠️ Update failed: ${describeError(err)}`, false, "invalid");
      }
      if (outcome.alreadyInProgress) {
        return reply("⏳ An update is already in progress.", false, "busy");
      }
      if (outcome.status === "up-to-date") {
        return reply(`✅ Herald is up to date (v${outcome.current})`, true);
      }
      if (outcome.status === "source-manual") {
        const hint = outcome.hint ? `\n${outcome.hint}` : "";
        return reply(`ℹ️ ${outcome.message}${hint}`, true);
      }
      if (!outcome.ok) {
        const hint = outcome.hint ? `\n${outcome.hint}` : "";
        return reply(`⚠️ Update failed: ${outcome.message}${hint}`, false, "invalid");
      }
      if (outcome.status === "upgraded") {
        const to = outcome.target ?? outcome.latest ?? outcome.current;
        const result = reply(
          `⏳ Updating Herald v${outcome.current} -> v${to} — restarting daemon…`,
          true,
        );
        if (this.deps.beforeUpdateRestart) {
          try {
            await this.deps.beforeUpdateRestart();
          } catch {
            // Best-effort delivery flush before scheduling restart.
          }
        }
        outcome.triggerRestart?.();
        return result;
      }
      return reply(outcome.message, true);
    }

    return reply("Usage: /update | /update now", false, "invalid");
  }

  private async commandRetro(cmd: string): Promise<HandleResult> {
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined
        ? { ok, command: "retro", text: safe }
        : { ok, command: "retro", text: safe, reason };
    };

    const rest = stripCommandWord(cmd).trim();
    let days = 7;
    if (rest.length > 0) {
      if (!/^\d+$/.test(rest)) {
        return reply("Usage: /retro [days] (integer 1–90, default 7)", false, "invalid");
      }
      const parsed = Number.parseInt(rest, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
        return reply("Usage: /retro [days] (integer 1–90, default 7)", false, "invalid");
      }
      days = parsed;
    }

    if (!this.deps.runRetro) {
      return reply("/retro is unavailable in this session.", false, "invalid");
    }

    try {
      const text = await this.deps.runRetro(days);
      return reply(text, true);
    } catch (err) {
      return reply(`⚠️ Retro failed: ${describeError(err)}`, false, "invalid");
    }
  }

  private async commandDoctor(cmd: string): Promise<HandleResult> {
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined
        ? { ok, command: "doctor", text: safe }
        : { ok, command: "doctor", text: safe, reason };
    };

    const rest = stripCommandWord(cmd).trim().toLowerCase();
    if (rest.length > 0 && rest !== "refresh" && rest !== "--refresh") {
      return reply("Usage: /doctor [refresh]", false, "invalid");
    }
    const force = rest === "refresh" || rest === "--refresh";

    if (!this.deps.runDoctor) {
      return reply("/doctor is unavailable in this session.", false, "invalid");
    }

    if (this.inFlightDoctor !== null) {
      return this.inFlightDoctor;
    }
    const run = (async (): Promise<HandleResult> => {
      try {
        const text = await this.deps.runDoctor!({ force });
        return reply(text, true);
      } catch (err) {
        return reply(`⚠️ Doctor check failed: ${describeError(err)}`, false, "invalid");
      }
    })();
    this.inFlightDoctor = run;
    try {
      return await run;
    } finally {
      if (this.inFlightDoctor === run) {
        this.inFlightDoctor = null;
      }
    }
  }

  private dropQueue(): number {
    const dropped = this.queue.length;
    this.queue.length = 0;
    return dropped;
  }

  private async cancelInFlight(): Promise<void> {
    this.currentController?.abort();
    const sessionId = this.currentSessionId;
    const runner = this.runner;
    if (sessionId !== null && runner !== null) {
      try {
        await runner.cancel(sessionId);
      } catch {
        // Best-effort cancel.
      }
    }
  }

  private async commandNew(): Promise<HandleResult> {
    try {
      this.deps.onHumanInput?.();
    } catch {
      // Best-effort reset.
    }
    const droppedQueued = this.dropQueue();
    await this.cancelInFlight();
    const sessionId = getHubState(this.db, SESSION_STATE_KEY);
    const runner = this.runner;
    if (sessionId !== null && runner !== null) {
      try {
        await runner.closeSession(sessionId);
      } catch {
        // Best-effort close.
      }
    }
    if (runner !== null) {
      try {
        await runner.close();
      } catch {
        // Best-effort close.
      }
    }
    this.runner = null;
    this.currentSessionId = null;
    this.sessionSupportsImages = false;
    this.supervisorCache.clear();
    if (sessionId !== null) {
      try {
        this.deps.onSessionReset?.(sessionId);
      } catch {
        // Best-effort cache cleanup.
      }
    }
    setHubState(this.db, SESSION_STATE_KEY, null);
    setHubState(this.db, SESSION_STARTED_AT_KEY, null);
    setHubState(this.db, SESSION_START_MSG_ID_KEY, String(this.latestMessageId()));
    this.postSystemMessage("Hub session reset");
    this.emit({ type: "session_reset" });
    return { ok: true, command: "new", droppedQueued };
  }

  private async commandStop(): Promise<HandleResult> {
    if (!this.pumping && this.queue.length === 0) {
      return { ok: false, reason: "idle" };
    }
    const droppedQueued = this.dropQueue();
    await this.cancelInFlight();
    this.emit({ type: "stopped", droppedQueued });
    this.postSystemMessage(`Stopped (dropped ${droppedQueued} queued)`);
    return { ok: true, command: "stop", droppedQueued };
  }

  private async commandUsage(): Promise<HandleResult> {
    if (this.inFlightUsage !== null) {
      return this.inFlightUsage;
    }
    const run = (async (): Promise<HandleResult> => {
      let text: string;
      try {
        const runUsage = this.deps.runUsage ?? defaultRunUsage;
        text = redactSecrets(await runUsage(), this.secrets);
      } catch (err) {
        text = redactSecrets(describeError(err), this.secrets);
      }
      this.postSystemMessage(text);
      this.emit({ type: "usage", text });
      return { ok: true, command: "usage", text };
    })();
    this.inFlightUsage = run;
    try {
      return await run;
    } finally {
      if (this.inFlightUsage === run) {
        this.inFlightUsage = null;
      }
    }
  }

  private commandStatus(): HandleResult {
    const tasks = listTasks(this.db);
    let active = 0;
    let ready = 0;
    let waiting = 0;
    let blocked = 0;
    let failed = 0;
    for (const task of tasks) {
      if (task.status === "in_progress") active += 1;
      else if (task.status === "ready") ready += 1;
      else if (task.status === "waiting_approval") waiting += 1;
      else if (task.status === "blocked") blocked += 1;
      else if (task.status === "failed") failed += 1;
    }
    const fmtModel = (value: string): string => (value.trim().length > 0 ? value : "(default)");
    const boardParts = [`${active} active`, `${ready} ready`];
    if (waiting > 0) boardParts.push(`${waiting} approval`);
    if (blocked > 0) boardParts.push(`${blocked} blocked`);
    if (failed > 0) boardParts.push(`${failed} failed`);
    const sessionLine = formatHubSessionLine(this.getSessionStats());
    const text = redactSecrets(
      [
        `Profile: ${this.config.profile} (${this.config.execution.mode} · guardrails: ${this.config.guardrails.mode})`,
        `Models: hub=${fmtModel(this.config.models.hub)} · worker=${fmtModel(this.config.models.worker)}`,
        `Board: ${boardParts.join(" · ")}`,
        sessionLine,
      ].join("\n"),
      this.secrets,
    );
    this.postSystemMessage(text);
    return { ok: true, command: "status", text };
  }

  private commandTasks(): HandleResult {
    const active = listTasks(this.db).filter((task) => !TERMINAL_TASK_STATUSES.has(task.status));
    const text = redactSecrets(
      active.length === 0
        ? "No active tasks"
        : active.map((task) => `${task.id} [${task.status}] ${task.title}`).join("\n"),
      this.secrets,
    );
    this.postSystemMessage(text);
    return { ok: true, command: "tasks", text };
  }

  private commandTask(cmd: string): HandleResult {
    const taskId = stripCommandWord(cmd).split(/\s+/)[0]?.trim() ?? "";
    if (taskId.length === 0) {
      const text = "Usage: /task <id>";
      this.postSystemMessage(text);
      return { ok: false, command: "task", text, reason: "empty" };
    }
    const task = getTask(this.db, taskId);
    if (task === null) {
      const text = redactSecrets(`Unknown task: ${taskId}`, this.secrets);
      this.postSystemMessage(text);
      return { ok: false, command: "task", text, reason: "not_found" };
    }
    const events = listTaskEvents(this.db, taskId);
    const attempts = listTaskAttempts(this.db, taskId);
    const text = redactSecrets(formatTaskMarkdownReport(task, events, attempts, this.now()).trim(), this.secrets);
    this.postSystemMessage(text);
    return { ok: true, command: "task", text };
  }

  private commandWave(cmd: string): HandleResult {
    const waveId = stripCommandWord(cmd).split(/\s+/)[0]?.trim() ?? "";
    if (waveId.length === 0) {
      const waves = listWaves(this.db).slice(0, 8);
      if (waves.length === 0) {
        const text = "No waves found. Usage: /wave <id>";
        this.postSystemMessage(text);
        return { ok: false, command: "wave", text, reason: "empty" };
      }
      const text = redactSecrets(
        waves
          .map(
            (w) =>
              `${w.waveId}: ${w.counts.done}/${w.total} done` +
              (w.counts.failed > 0 ? `, ${w.counts.failed} failed` : "") +
              (w.counts.blocked > 0 ? `, ${w.counts.blocked} blocked` : ""),
          )
          .join("\n"),
        this.secrets,
      );
      this.postSystemMessage(text);
      return { ok: true, command: "wave", text };
    }
    const wave = getWaveSummary(this.db, waveId);
    if (wave.total === 0) {
      const text = redactSecrets(`Unknown wave: ${waveId}`, this.secrets);
      this.postSystemMessage(text);
      return { ok: false, command: "wave", text, reason: "not_found" };
    }
    const nowSec = this.now();
    const metricsByTaskId: Record<string, ReturnType<typeof computeTaskMetrics>> = {};
    for (const task of wave.tasks) {
      metricsByTaskId[task.id] = computeTaskMetrics(task, listTaskEvents(this.db, task.id), nowSec);
    }
    const text = redactSecrets(formatWaveMarkdownReport(wave, wave.tasks, metricsByTaskId).trim(), this.secrets);
    this.postSystemMessage(text);
    return { ok: true, command: "wave", text };
  }

  /** Replies with the current skills index (spec §7.3); never throws. */
  private commandSkills(): HandleResult {
    const rendered = (this.deps.skillsIndex?.() ?? "").trim();
    const text = redactSecrets(rendered.length > 0 ? rendered : "No skills yet.", this.secrets);
    this.postSystemMessage(text);
    return { ok: true, command: "skills", text };
  }

  /**
   * `/loop` (chat-ops spec §5.3): `/loop <interval> <text…>` creates the prompt
   * job `loop-<slug>-<n>` through `deps.cron`; `/loop stop <id>` removes one,
   * `/loop list` lists the `loop-*` jobs, anything else prints the usage.
   * Never throws; a failed daemon-side reload is appended as a ⚠️ line.
   */
  private commandLoop(cmd: string): HandleResult {
    // The reply echoes user text and daemon errors: redact like /usage and /tasks do.
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined ? { ok, command: "loop", text: safe } : { ok, command: "loop", text: safe, reason };
    };
    const cron = this.deps.cron;
    if (cron === undefined) {
      return reply("/loop is unavailable: this hub has no cron control.", false, "invalid");
    }
    try {
      return this.loopDispatch(cron, cmd, reply);
    } catch (err) {
      // e.g. a corrupt config.json under the control's loadConfig: a reply, never a throw.
      return reply(`⚠️ loop failed: ${describeError(err)}`, false, "invalid");
    }
  }

  private loopDispatch(
    cron: CronControl,
    cmd: string,
    reply: (text: string, ok: boolean, reason?: HandleResult["reason"]) => HandleResult,
  ): HandleResult {
    const rest = stripCommandWord(cmd);
    if (rest.length === 0) return reply(LOOP_USAGE, false, "empty");
    const sub = (rest.split(/\s+/)[0] ?? "").toLowerCase();

    if (sub === "stop") {
      const id = rest.slice(4).trim();
      if (id.length === 0) return reply(LOOP_USAGE, false, "empty");
      const result = cron.remove(id);
      if (!result.removed) {
        if (result.reload !== null && !result.reload.ok) {
          return reply(`⚠️ loop stop failed: ${result.reload.error}`, false, "invalid");
        }
        return reply(`Unknown loop job: ${id}`, false, "not_found");
      }
      const warning = result.reload !== null && !result.reload.ok ? `\n⚠️ not deactivated yet: ${result.reload.error}` : "";
      return reply(`🔁 stopped ${id}${warning}`, true);
    }

    if (sub === "list") {
      const loops = cron.list().filter((entry) => entry.job.id.startsWith("loop-"));
      if (loops.length === 0) return reply("No loop jobs.", true);
      const lines = loops.map(({ job, state }) => {
        const paused = job.paused === true ? " [paused]" : "";
        const cadence = job.intervalSec !== undefined ? `every ${formatInterval(job.intervalSec)}` : `cron "${job.cron ?? ""}"`;
        const last = state?.lastStatus ?? "never";
        const next = state?.nextRunAt ?? "-";
        return `${job.id}  ${cadence}${paused}  last=${last}  next=${next}  — "${job.prompt ?? ""}"`;
      });
      return reply(lines.join("\n"), true);
    }

    // /loop <interval> <text…>
    const match = /^(\S+)\s+([\s\S]+)$/.exec(rest);
    if (match === null) {
      return reply(`⚠️ missing text after the interval "${sub}"\n${LOOP_USAGE}`, false, "empty");
    }
    const interval = match[1]!;
    const text = match[2]!.trim();
    if (parseInterval(interval) === null) {
      return reply(`⚠️ invalid interval "${interval}" — use 30s, 10m, 2h or 1d\n${LOOP_USAGE}`, false, "invalid");
    }
    const taken = new Set(cron.list().map((entry) => entry.job.id));
    const id = nextLoopId(loopSlug(text), taken);
    const result = cron.add({ id, interval, prompt: text });
    if (!result.ok) {
      return reply(`⚠️ loop not created:\n${result.problems.map((problem) => `- ${problem}`).join("\n")}`, false, "invalid");
    }
    const warning = result.reload.ok ? "" : `\n⚠️ not activated yet: ${result.reload.error}`;
    return reply(`🔁 ${id}: every ${interval} — "${text}"\nstop with /loop stop ${id}${warning}`, true);
  }

  /**
   * `/search` (chat-ops spec §8): `/search <query>` answers with the top
   * `SEARCH_CHAT_LIMIT` hits, one line each, without a model turn; a bare
   * `/search` prints the usage. `/search facts <query>` (memory-facts II spec
   * §4.3) asks the dep for the `facts` kind — the memory files instead of the
   * database; the word `facts` counts as the keyword only when a query
   * follows it, so `/search facts` alone searches for the word "facts".
   * Never throws; a failing search is a ⚠️ line.
   */
  private commandSearch(cmd: string): HandleResult {
    // The reply echoes stored task text and chat messages: redact like /tasks does.
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined ? { ok, command: "search", text: safe } : { ok, command: "search", text: safe, reason };
    };
    const rest = stripCommandWord(cmd).trim();
    if (rest.length === 0) return reply(SEARCH_USAGE, false, "empty");
    const factsOnly = FACTS_KEYWORD.test(rest);
    const query = factsOnly ? rest.replace(FACTS_KEYWORD, "") : rest;
    const search = this.deps.search;
    if (search === undefined) {
      return reply("/search is unavailable: this hub has no search index.", false, "invalid");
    }
    let hits: SearchHit[];
    try {
      hits = search(query, factsOnly ? { limit: SEARCH_CHAT_LIMIT, kinds: ["facts"] } : { limit: SEARCH_CHAT_LIMIT });
    } catch (err) {
      return reply(`⚠️ search failed: ${describeError(err)}`, false, "invalid");
    }
    if (hits.length === 0) return reply(`No hits for "${query}".`, true);
    // The daemon's dep already applies the limit; a custom dep cannot overflow the chat either.
    return reply(hits.slice(0, SEARCH_CHAT_LIMIT).map((hit) => formatSearchHit(hit)).join("\n"), true);
  }

  /**
   * `/model` shows current configured models (and cached available models),
   * while `/model <modelId>` switches the active hub session FIRST (when warm
   * and supported) and only then persists via `deps.setHubModel` and updates
   * in-memory config.
   */
  private async commandModel(cmd: string): Promise<HandleResult> {
    const reply = (text: string, ok: boolean, reason?: HandleResult["reason"]): HandleResult => {
      const safe = redactSecrets(text, this.secrets);
      this.postSystemMessage(safe);
      return reason === undefined ? { ok, command: "model", text: safe } : { ok, command: "model", text: safe, reason };
    };

    const rest = stripCommandWord(cmd).trim();
    if (rest.length === 0) {
      const m = this.config.models;
      const fmt = (value: string): string => (value.trim().length > 0 ? value : "(agent default)");
      const lines = [
        `hub: ${fmt(m.hub)}`,
        `worker: ${fmt(m.worker)}`,
        `complexWorker: ${fmt(m.complexWorker)}`,
        `judge: ${fmt(m.judge)}`,
        `reflector: ${fmt(m.reflector)}`,
        `curator: ${fmt(m.curator)}`,
        this.lastAvailableModels.length > 0
          ? `available: ${this.lastAvailableModels.join(", ")}`
          : "available: (shown after a session starts)",
      ];
      return reply(lines.join("\n"), true);
    }

    if (/\s/.test(rest)) {
      return reply("Usage: /model [modelId]", false, "invalid");
    }

    if (this.pumping) {
      return reply(
        "⚠️ Cannot switch hub model while a turn is in progress. Wait for it to finish or send /stop first.",
        false,
        "busy",
      );
    }

    const modelId = rest;
    const prevModel = this.config.models.hub;
    const hasWarmSession =
      this.currentSessionId !== null && this.runner !== null && typeof this.runner.setModel === "function";
    let switchedLive = false;

    if (hasWarmSession) {
      let setResult: { applied: boolean; reason?: string } | void;
      try {
        setResult = await this.runner!.setModel!(this.currentSessionId!, modelId);
      } catch (err) {
        return reply(`⚠️ Failed to switch hub model to ${modelId}: ${describeError(err)}`, false, "invalid");
      }
      if (setResult !== undefined && !setResult.applied) {
        const detail = setResult.reason ? `: ${setResult.reason}` : "";
        return reply(
          `⚠️ ACP backend did not apply live model switch to ${modelId}${detail}. Configuration was not changed.`,
          false,
          "invalid",
        );
      }
      switchedLive = true;
    }

    if (this.deps.setHubModel !== undefined) {
      let persisted: { ok: boolean; error?: string };
      try {
        persisted = await this.deps.setHubModel(modelId);
      } catch (err) {
        persisted = { ok: false, error: describeError(err) };
      }
      if (!persisted.ok) {
        let rollbackNote = "";
        if (
          switchedLive &&
          prevModel.trim().length > 0 &&
          this.currentSessionId !== null &&
          typeof this.runner?.setModel === "function"
        ) {
          try {
            const rb = await this.runner.setModel(this.currentSessionId, prevModel);
            if (rb === undefined || rb.applied) {
              rollbackNote = ` Active session rolled back to ${prevModel}.`;
            } else {
              rollbackNote = ` Rollback to ${prevModel} was not applied (${rb.reason ?? "unsupported"}); active session temporarily diverges on ${modelId}.`;
            }
          } catch (err) {
            rollbackNote = ` Rollback to ${prevModel} failed (${describeError(err)}); active session temporarily diverges on ${modelId}.`;
          }
        } else if (switchedLive) {
          rollbackNote = ` Active session temporarily diverges on ${modelId}.`;
        }
        return reply(
          `⚠️ Failed to save hub model ${modelId}: ${persisted.error ?? "unknown error"}.${rollbackNote}`,
          false,
          "invalid",
        );
      }
    }

    this.config = {
      ...this.config,
      models: {
        ...this.config.models,
        hub: modelId,
      },
    };
    if (!hasWarmSession) {
      return reply(
        `✓ Hub model switched to ${modelId} (no active session — model ID will be validated on next turn)`,
        true,
      );
    }
    return reply(`✓ Hub model switched to ${modelId}`, true);
  }

  // --------------------------------------------------------------------- stop

  /** Cancels the in-flight turn, drops the queue, cancels pending approvals, closes the runner. Idempotent. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearReapTimer();
    this.dropQueue();
    await this.cancelInFlight();
    this.approvals.cancelAll();
    const runner = this.runner;
    this.runner = null;
    this.currentSessionId = null;
    this.sessionSupportsImages = false;
    this.supervisorCache.clear();
    if (runner !== null) {
      try {
        await runner.close();
      } catch {
        // Best-effort close.
      }
    }
    this.flushIdleWaiters();
  }
}
