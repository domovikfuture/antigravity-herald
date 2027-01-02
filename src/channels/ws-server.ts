// Authenticated loopback WS/HTTP server (spec section 5.2/5.5): the terminal
// CLI client's only entry point into the unified chat. Binds strictly to a
// loopback address, authenticates every /api/* route and the /ws upgrade with
// a constant-time bearer token comparison against daemon.token.

import { createHash, timingSafeEqual } from "node:crypto";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket } from "bun";
import {
  cancelTask,
  cancelWave,
  completeTaskManual,
  computeTaskMetrics,
  createWaveTasks,
  GENERAL_PROJECT_SLUG,
  type TaskComplexity,
  type WaveTaskSpec,
  createTask,
  getTask,
  getWaveSummary,
  listMessagesSince,
  listPendingApprovals,
  listRecentMessages,
  listTaskAttempts,
  listTaskEvents,
  listTasks,
  listWaves,
  MAX_WORKER_TASK_BODY_CHARS,
  retryTask,
  setTaskPrUrl,
  unblockTask,
  type StoredMessage,
  type TaskRecord,
  type TaskStatus,
  type TaskWorkflow,
} from "../kanban/state";
import type { ApprovalScope } from "../acp/permissions";
import { fetchParsedUsage, type ParsedUsageSnapshot } from "../acp/usage";
import type { TaskActivityEvent } from "../kanban/worker";
import { getTaskDiffSnapshot, type TaskDiffSnapshot } from "../kanban/worktree";
import { checkDeliverableFile, type Attachment } from "../media";
import type { HubEvent, HubOrchestrator } from "../hub/orchestrator";
import type { CronReloadOutcome } from "../cron/manager";
import { errorMessage } from "../util";
import { CLI_VERSION } from "../version";
import { renderWebUiHtml } from "./web-ui";
import { renderAppIconSvg, renderManifestJson, renderServiceWorkerJs } from "./web-ui/pwa";
import { handleExtendedApiRoute, type WsApiDeps } from "./ws-api";

export type {
  ConfigApiSnapshot,
  ConfigPatchInput,
  CronApiJob,
  DaemonUpgradeRequest,
  DaemonUpgradeResponse,
  LogTailItem,
  MemoryFileItem,
  PermissionRuleMutationInput,
  SkillsApiSnapshot,
  WsApiDeps,
} from "./ws-api";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One shape for the reload result on both sides of `POST /api/cron/reload` (chat-ops spec §5.2). */
export type CronReloadResult = CronReloadOutcome;

/** Unified reload result returned by `POST /api/reload`. */
export type ConfigReloadResult =
  | {
      ok: true;
      reloaded: string[];
      mcpCount: number;
      projectCount: number;
      cron: CronReloadResult;
    }
  | { ok: false; error: string };

/** Non-secret daemon metadata exposed by `GET /api/status` for local UI clients. */
export interface WsServerMeta {
  profile: string;
  version: string;
  executionMode: string;
  maxInProgress?: number;
  quotaFloorPct?: number;
  guardrailsMode?: string;
  models: { hub: string; worker: string; judge: string };
  availableModels?: string[];
  telegramEnabled: boolean;
  mcpCount?: number;
  projects: Array<{ slug: string; name: string; defaultBranch: string }>;
  getSkillsCount?: () => number;
  skills?: Array<{ name: string; description: string; scope: string }>;
  getSkills?: () => Array<{ name: string; description: string; scope: string }>;
  updateAvailable?: { current: string; latest: string } | null;
}

/** All valid Kanban task statuses, shared with query validation and status counts. */
export const ALLOWED_TASK_STATUSES: readonly TaskStatus[] = [
  "todo",
  "ready",
  "in_progress",
  "waiting_approval",
  "blocked",
  "done",
  "failed",
  "cancelled",
];

const ALLOWED_TASK_STATUS_SET = new Set<string>(ALLOWED_TASK_STATUSES);

export interface WsServerOptions {
  /** 0 picks an ephemeral port. */
  port: number;
  /** The daemon token from `~/.herald/daemon.token`. */
  token: string;
  orchestrator: HubOrchestrator;
  db: Database;
  /** Optional non-secret runtime metadata served by `GET /api/status`. */
  meta?: WsServerMeta;
  /** Optional dynamic provider for `meta` (used after hot reload); overrides `meta`. */
  getMeta?: () => WsServerMeta;
  /** Optional hook invoked after task creation, retry, or unblock to wake the dispatcher immediately. */
  wakeDispatcher?: () => void;
  /** Optional hook returning buffered live worker activity events for a task. */
  getTaskActivity?: (taskId: string) => TaskActivityEvent[];
  /** Optional hook returning the latest live phase/tool summary for an active task. */
  getActiveTaskSummary?: (
    taskId: string,
  ) => { phase: string; lastTool: string | null; lastActivityAt: number } | null;
  /** Optional hook aborting an in-flight worker immediately after cancelling a task. */
  abortTask?: (taskId: string) => boolean;
  /** Optional hook returning a redacted diff snapshot for a task worktree. */
  getTaskDiff?: (task: TaskRecord) => Promise<TaskDiffSnapshot>;
  /** Optional hook returning structured Antigravity quota/usage data (`GET /api/usage`). */
  getUsage?: (opts?: { force?: boolean }) => Promise<ParsedUsageSnapshot>;
  /** Extended Control Plane API callbacks (config, permissions, MCP, cron, memory, skills, search, doctor, logs, uploads). */
  api?: WsApiDeps;
  /**
   * Hot reload of cron jobs (chat-ops spec §5.2): re-reads `config.json` and
   * applies `cronJobs` to the live scheduler. Called by `POST /api/cron/reload`
   * after `herald cron add|remove|pause|resume`. Absent → that route answers 501.
   */
  reloadCron?: () => CronReloadResult;
  /**
   * Unified hot reload (`POST /api/reload`): re-reads `config.json` and
   * atomically applies config, models, projects, MCP servers, and cron jobs.
   * Absent → that route answers 501.
   */
  reloadConfig?: () => ConfigReloadResult;
  /** Loopback address only; default "127.0.0.1". */
  host?: string;
  /** Maximum accepted JSON body size in bytes; default 65536. */
  maxBodyBytes?: number;
  /** HTTP idle timeout in seconds (10..255); default 120 so slow endpoints like /api/usage and /api/doctor never drop at Bun's 10s default. */
  idleTimeoutSec?: number;
  /**
   * Called synchronously when an orchestrator handler throws for an incoming
   * frame (must NOT be async: a rejected promise from an async listener would
   * be unhandled). A throwing listener is caught and never breaks the reply;
   * the client still receives `{type:"error", error:"internal"}`. This is the
   * operator's signal in the daemon log.
   */
  onError?: (err: unknown) => void;
}

export interface WsServerHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

interface WsClientData {
  unsubscribe: (() => void) | null;
  /** `after` id from the upgrade query; null when the client asked for no replay. */
  after: number | null;
  /** While a replay is being flushed, live events buffer here instead of the socket. */
  merger: ReplayMerger | null;
}

/** Default HTTP idle timeout in seconds for Bun.serve (covers ~11s `agy usage` & `herald doctor`). */
export const DEFAULT_HTTP_IDLE_TIMEOUT_SEC = 120;

/** Upper bound for one replay window (`?after=<id>`); clients page via reconnects. */
const REPLAY_DEFAULT_LIMIT = 500;

const WEB_UI_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss:; img-src 'self' data: blob:; media-src 'self' blob:",
} as const;

// ---------------------------------------------------------------------------
// Replay merger (pure): merges persisted history with concurrently buffered
// live events so a reconnecting client sees each message exactly once.
// ---------------------------------------------------------------------------

export interface ReplayMerger {
  /** Live events captured while the replay snapshot is being prepared. */
  buffer: HubEvent[];
  /**
   * Merges a persisted replay window with the buffered live events. Returns
   * the replayed messages (ascending, as given) and the buffered live events
   * minus `message` events whose id is <= the highest replayed id (or <=
   * `after` when nothing was replayed) — those already appear in the replay.
   */
  finish(replayed: StoredMessage[]): { replayed: StoredMessage[]; live: HubEvent[] };
}

/** Creates a merger for a client that asked to replay everything after `after`. */
export function createReplayMerger(after: number): ReplayMerger {
  const buffer: HubEvent[] = [];
  return {
    buffer,
    finish(replayed) {
      const lastId = replayed.length > 0 ? replayed[replayed.length - 1]!.id : after;
      const live = buffer.splice(0).filter((event) => {
        if (event.type !== "message") return true;
        return event.message.id > lastId;
      });
      return { replayed: [...replayed], live };
    },
  };
}

type BodyResult = { ok: true; body: unknown } | { ok: false; status: number; error: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Only loopback binds are allowed; anything else is refused at startup. */
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

/** Constant-time string comparison: hash both sides, compare fixed-size digests. */
function constantTimeEquals(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(.+)$/.exec(header.trim());
  return match === null ? null : match[1]!.trim();
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readJsonBody(req: Request, maxBodyBytes: number): Promise<BodyResult> {
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBodyBytes) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    return { ok: true, body: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

/** Numeric value of a pure integer literal ("42"); null for "", "abc", "-1", "1.5", "12abc". */
function integerLiteral(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) ? value : null;
}

/** Accepts only positive integer literals ("1", "42"); rejects "", "abc", "0", "-1", "1.5", "12abc". */
function parsePositiveInt(raw: string): number | null {
  const value = integerLiteral(raw);
  return value !== null && value > 0 ? value : null;
}

/** Accepts only non-negative integer literals ("0", "42"); rejects "", "abc", "-1", "1.5". */
function parseNonNegativeInt(raw: string): number | null {
  return integerLiteral(raw);
}

function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Validates an `attachments` list from a client frame or POST body
 * (spec §3.5): an array of `{ path, kind, mimeType, bytes, name }` objects
 * with an absolute, existing regular file at `path`. Returns the parsed
 * Attachment objects, or null when any entry is invalid (frame rejected with
 * `invalid_attachments` / HTTP 400). Files are the channel's responsibility:
 * the client must have saved them already.
 */
export function parseAttachments(value: unknown): Attachment[] | null {
  if (!Array.isArray(value)) return null;
  const out: Attachment[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.path !== "string" || !path.isAbsolute(record.path)) return null;
    if (record.kind !== "image" && record.kind !== "document") return null;
    if (typeof record.mimeType !== "string" || record.mimeType.length === 0) return null;
    if (typeof record.bytes !== "number" || !Number.isInteger(record.bytes) || record.bytes < 0) return null;
    if (typeof record.name !== "string" || record.name.length === 0) return null;
    if (!checkDeliverableFile(record.path).ok) return null;
    out.push({
      path: record.path,
      kind: record.kind,
      mimeType: record.mimeType,
      bytes: record.bytes,
      name: record.name,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// startWsServer
// ---------------------------------------------------------------------------

export async function startWsServer(opts: WsServerOptions): Promise<WsServerHandle> {
  const host = opts.host ?? "127.0.0.1";
  if (!isLoopbackHost(host)) {
    throw new Error(`startWsServer refuses to bind non-loopback host: ${host}`);
  }
  const maxBodyBytes = opts.maxBodyBytes ?? 65_536;
  const { orchestrator, db, token } = opts;

  const isAuthorized = (req: Request): boolean => {
    const provided = bearerToken(req);
    return provided !== null && constantTimeEquals(provided, token);
  };

  // Browser WebSocket API cannot set Authorization headers; /ws additionally accepts `?token=`.
  const isWsAuthorized = (req: Request, url: URL): boolean => {
    if (isAuthorized(req)) return true;
    const queryToken = url.searchParams.get("token");
    return queryToken !== null && constantTimeEquals(queryToken, token);
  };

  const wakeDispatcher = (): void => {
    try {
      opts.wakeDispatcher?.();
    } catch (err) {
      try {
        opts.onError?.(err);
      } catch {
        // The listener is diagnostic only; never break the HTTP response.
      }
    }
  };

  const unauthorized = (): Response => json(401, { error: "unauthorized" });
  const methodNotAllowed = (): Response => json(405, { error: "method_not_allowed" });
  const notFound = (): Response => json(404, { error: "not_found" });

  let cachedUsage: ParsedUsageSnapshot | null = null;
  let inFlightUsage: Promise<ParsedUsageSnapshot> | null = null;
  const USAGE_CACHE_TTL_MS = 15_000;

  const getUsage = async (url: URL): Promise<Response> => {
    const refreshRaw = url.searchParams.get("refresh");
    const force = refreshRaw === "1" || refreshRaw === "true";
    if (opts.getUsage !== undefined) {
      const snapshot = await opts.getUsage({ force });
      return json(200, snapshot);
    }
    if (!force && cachedUsage !== null && Date.now() - cachedUsage.fetchedAt < USAGE_CACHE_TTL_MS) {
      return json(200, cachedUsage);
    }
    if (inFlightUsage !== null) {
      return json(200, await inFlightUsage);
    }
    const run = fetchParsedUsage();
    inFlightUsage = run;
    try {
      const snapshot = await run;
      if (snapshot.ok) cachedUsage = snapshot;
      return json(200, snapshot);
    } finally {
      if (inFlightUsage === run) inFlightUsage = null;
    }
  };

  const getStatus = (): Response => {
    const counts: Record<TaskStatus, number> = {
      todo: 0,
      ready: 0,
      in_progress: 0,
      waiting_approval: 0,
      blocked: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    };
    const activeTasks: Array<{
      id: string;
      title: string;
      projectSlug: string;
      startedAt: number | null;
      phase?: string;
      lastTool?: string | null;
      lastActivityAt?: number;
    }> = [];
    for (const task of listTasks(db)) {
      counts[task.status] = (counts[task.status] ?? 0) + 1;
      if (task.status === "in_progress") {
        const live = opts.getActiveTaskSummary?.(task.id) ?? null;
        activeTasks.push({
          id: task.id,
          title: task.title,
          projectSlug: task.projectSlug,
          startedAt: task.startedAt,
          ...(live !== null
            ? {
                phase: live.phase,
                lastTool: live.lastTool,
                lastActivityAt: live.lastActivityAt,
              }
            : {}),
        });
      }
    }
    activeTasks.sort((a, b) => {
      if (a.startedAt !== b.startedAt) {
        if (a.startedAt === null) return 1;
        if (b.startedAt === null) return -1;
        return a.startedAt - b.startedAt;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const meta: WsServerMeta = opts.getMeta?.() ?? opts.meta ?? {
      profile: "default",
      version: CLI_VERSION,
      executionMode: "gated",
      models: { hub: "", worker: "", judge: "" },
      telegramEnabled: false,
      projects: [],
    };
    let skillsCount = 0;
    if (meta.getSkillsCount !== undefined) {
      try {
        skillsCount = meta.getSkillsCount();
      } catch {
        skillsCount = 0;
      }
    }
    let skills: Array<{ name: string; description: string; scope: string }> = [];
    if (meta.getSkills !== undefined) {
      try {
        skills = meta.getSkills();
      } catch {
        skills = [];
      }
    } else if (Array.isArray(meta.skills)) {
      skills = meta.skills;
    }
    return json(200, {
      profile: meta.profile,
      version: meta.version,
      executionMode: meta.executionMode,
      ...(meta.maxInProgress !== undefined ? { maxInProgress: meta.maxInProgress } : {}),
      ...(meta.quotaFloorPct !== undefined ? { quotaFloorPct: meta.quotaFloorPct } : {}),
      ...(meta.guardrailsMode !== undefined ? { guardrailsMode: meta.guardrailsMode } : {}),
      ...(meta.updateAvailable ? { updateAvailable: meta.updateAvailable } : {}),
      models: meta.models,
      availableModels: meta.availableModels ?? orchestrator.getAvailableModels?.() ?? [],
      telegramEnabled: meta.telegramEnabled,
      mcpCount: meta.mcpCount ?? 0,
      projects: meta.projects,
      skillsCount,
      skills,
      counts,
      activeTasks,
      hubSession: orchestrator.getSessionStats?.() ?? null,
      pendingApprovals: listPendingApprovals(db).map((row) => {
        const meta = orchestrator.getPendingApprovalMeta?.(row.id);
        return meta ? { ...row, ...meta } : row;
      }),
    });
  };

  const getTasks = (url: URL): Response => {
    const statusRaw = url.searchParams.get("status");
    let status: TaskStatus | undefined;
    if (statusRaw !== null) {
      if (!ALLOWED_TASK_STATUS_SET.has(statusRaw)) {
        return json(400, { error: "invalid_status" });
      }
      status = statusRaw as TaskStatus;
    }
    const projectRaw = url.searchParams.get("project");
    const projectSlug = projectRaw !== null && projectRaw.length > 0 ? projectRaw : undefined;
    const waveRaw = url.searchParams.get("wave");
    const waveId = waveRaw !== null && waveRaw.trim().length > 0 ? waveRaw.trim() : undefined;
    return json(200, { tasks: listTasks(db, { status, projectSlug, waveId }) });
  };

  const createTaskFromPayload = (
    body: Record<string, unknown>,
  ): { ok: true; task: TaskRecord } | { ok: false; error: string } => {
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      return { ok: false, error: "invalid_title" };
    }
    if (body.body !== undefined && typeof body.body !== "string") {
      return { ok: false, error: "invalid_body" };
    }
    const currentMeta = opts.getMeta?.() ?? opts.meta;
    let projectSlug: string;
    const rawProject = body.projectSlug;
    if (rawProject === undefined && currentMeta !== undefined && currentMeta.projects.length > 0) {
      projectSlug = currentMeta.projects[0]!.slug;
    } else if (typeof rawProject === "string" && rawProject.trim().length > 0) {
      projectSlug = rawProject.trim();
    } else {
      return { ok: false, error: "invalid_project" };
    }
    if (
      projectSlug !== GENERAL_PROJECT_SLUG &&
      currentMeta !== undefined &&
      currentMeta.projects.length > 0 &&
      !currentMeta.projects.some((project) => project.slug === projectSlug)
    ) {
      return { ok: false, error: "unknown_project" };
    }
    let workflow: TaskWorkflow;
    if (projectSlug === GENERAL_PROJECT_SLUG) {
      workflow = "single-pass";
    } else if (body.workflow === undefined) {
      workflow = currentMeta?.executionMode === "single-pass" ? "single-pass" : "gated";
    } else if (body.workflow === "single-pass" || body.workflow === "gated") {
      workflow = body.workflow;
    } else {
      return { ok: false, error: "invalid_workflow" };
    }
    let complexity: TaskComplexity = "normal";
    if (body.complexity !== undefined) {
      if (body.complexity !== "normal" && body.complexity !== "complex") {
        return { ok: false, error: "invalid_complexity" };
      }
      complexity = body.complexity;
    }
    let priority = 0;
    if (body.priority !== undefined) {
      if (typeof body.priority !== "number" || !Number.isInteger(body.priority)) {
        return { ok: false, error: "invalid_priority" };
      }
      priority = body.priority;
    }
    let dependsOn: string[] = [];
    if (body.dependsOn !== undefined) {
      if (
        !Array.isArray(body.dependsOn) ||
        !body.dependsOn.every((dep): dep is string => typeof dep === "string" && dep.trim().length > 0)
      ) {
        return { ok: false, error: "invalid_depends_on" };
      }
      dependsOn = body.dependsOn;
    }
    let branchName: string | undefined;
    if (body.branchName !== undefined && body.branchName !== null) {
      if (typeof body.branchName !== "string") {
        return { ok: false, error: "invalid_branch_name" };
      }
      branchName = body.branchName;
    }
    let task: TaskRecord;
    try {
      task = createTask(db, {
        title: body.title,
        body: body.body ?? "",
        projectSlug,
        workflow,
        complexity,
        waveId: typeof body.waveId === "string" ? body.waveId : undefined,
        branchName,
        priority,
        dependsOn,
      });
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    wakeDispatcher();
    return { ok: true, task };
  };

  const postTask = async (req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    if (parsed.body === null || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
      return json(400, { error: "invalid_body" });
    }
    const created = createTaskFromPayload(parsed.body as Record<string, unknown>);
    if (!created.ok) return json(400, { error: created.error });
    return json(201, { task: created.task });
  };

  const getTaskDetail = (taskId: string): Response => {
    const task = getTask(db, taskId);
    if (!task) return notFound();
    const events = listTaskEvents(db, taskId);
    return json(200, {
      task,
      events,
      metrics: computeTaskMetrics(task, events),
      attempts: listTaskAttempts(db, taskId),
      activity: opts.getTaskActivity?.(taskId) ?? [],
    });
  };

  const getTaskDiff = async (taskId: string): Promise<Response> => {
    const task = getTask(db, taskId);
    if (!task) return notFound();
    const projects = (opts.getMeta?.() ?? opts.meta)?.projects ?? [];
    const project = projects.find((candidate) => candidate.slug === task.projectSlug);
    const defaultBranch = project?.defaultBranch ?? "main";
    const snapshotFallback = (): Response | null => {
      if (task.finalDiff === null) return null;
      return json(200, {
        available: true,
        snapshot: true,
        branch: task.branchName ?? null,
        baseBranch: defaultBranch,
        diff: task.finalDiff,
        truncated: false,
        commits: task.finalCommits,
        dirtyFiles: [],
      } satisfies TaskDiffSnapshot & { snapshot: true });
    };
    if (opts.getTaskDiff !== undefined) {
      const live = await opts.getTaskDiff(task);
      if (!live.available) {
        const snap = snapshotFallback();
        if (snap !== null) return snap;
      }
      return json(200, live);
    }
    if (!task.workspacePath) {
      const snap = snapshotFallback();
      if (snap !== null) return snap;
      return json(200, {
        available: false,
        reason: "no_workspace",
        branch: null,
        baseBranch: defaultBranch,
        diff: "",
        truncated: false,
        commits: [],
        dirtyFiles: [],
      } satisfies TaskDiffSnapshot);
    }
    const live = await getTaskDiffSnapshot(task.workspacePath, defaultBranch);
    if (!live.available) {
      const snap = snapshotFallback();
      if (snap !== null) return snap;
    }
    return json(200, live);
  };

  const postTaskAction = async (
    taskId: string,
    action: "retry" | "cancel" | "unblock" | "complete",
    req: Request,
  ): Promise<Response> => {
    if (!getTask(db, taskId)) return notFound();
    try {
      if (action === "retry") {
        let feedback: string | undefined;
        const rawText = await req.text();
        if (rawText.trim().length > 0) {
          let bodyObj: unknown;
          try {
            bodyObj = JSON.parse(rawText);
          } catch {
            return json(400, { error: "invalid_json" });
          }
          if (bodyObj !== null && typeof bodyObj === "object" && !Array.isArray(bodyObj)) {
            const rawFeedback = (bodyObj as { feedback?: unknown }).feedback;
            if (rawFeedback !== undefined) {
              if (typeof rawFeedback !== "string") return json(400, { error: "invalid_feedback" });
              feedback = rawFeedback.trim() || undefined;
            }
          }
        }
        const task = retryTask(db, taskId, "cli", undefined, feedback);
        wakeDispatcher();
        const trimmedBodyLen = task.body.trim().length;
        const warning =
          trimmedBodyLen > MAX_WORKER_TASK_BODY_CHARS
            ? `task body is ${trimmedBodyLen} chars (exceeds worker prompt limit of ${MAX_WORKER_TASK_BODY_CHARS}); overflow will be truncated with a marker`
            : undefined;
        return json(200, warning ? { task, warning } : { task });
      }
      if (action === "cancel") {
        const task = cancelTask(db, taskId, "cli");
        opts.abortTask?.(taskId);
        return json(200, { task });
      }
      if (action === "complete") {
        let summary: string | undefined;
        let prUrl: string | undefined;
        const rawText = await req.text();
        if (rawText.trim().length > 0) {
          let bodyObj: unknown;
          try {
            bodyObj = JSON.parse(rawText);
          } catch {
            return json(400, { error: "invalid_json" });
          }
          if (bodyObj !== null && typeof bodyObj === "object" && !Array.isArray(bodyObj)) {
            const rawSummary = (bodyObj as { summary?: unknown }).summary;
            if (rawSummary !== undefined) {
              if (typeof rawSummary !== "string") return json(400, { error: "invalid_summary" });
              summary = rawSummary;
            }
            const rawPr = (bodyObj as { prUrl?: unknown }).prUrl;
            if (rawPr !== undefined && rawPr !== null) {
              if (typeof rawPr !== "string") return json(400, { error: "invalid_pr_url" });
              prUrl = rawPr.trim() || undefined;
            }
          }
        }
        opts.abortTask?.(taskId);
        if (prUrl !== undefined) setTaskPrUrl(db, taskId, prUrl);
        const task = completeTaskManual(db, taskId, summary, "cli");
        wakeDispatcher();
        return json(200, { ok: true, task });
      }
      const parsed = await readJsonBody(req, maxBodyBytes);
      if (!parsed.ok) return json(parsed.status, { error: parsed.error });
      if (parsed.body === null || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
        return json(400, { error: "invalid_body" });
      }
      const answer = (parsed.body as { answer?: unknown }).answer;
      if (typeof answer !== "string" || answer.trim().length === 0) {
        return json(400, { error: "invalid_answer" });
      }
      const task = unblockTask(db, taskId, answer.trim(), "cli");
      wakeDispatcher();
      return json(200, { task });
    } catch (err) {
      return json(400, { error: errorMessage(err) });
    }
  };

  const postMessage = async (req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { content?: unknown; source?: unknown; attachments?: unknown };
    if (typeof body.content !== "string") return json(400, { error: "invalid_body" });
    if (body.source !== undefined && body.source !== "cli") {
      return json(400, { error: "invalid_source" });
    }
    let attachments: Attachment[] = [];
    if (body.attachments !== undefined) {
      const parsedAttachments = parseAttachments(body.attachments);
      if (parsedAttachments === null) return json(400, { error: "invalid_attachments" });
      attachments = parsedAttachments;
    }
    const result = await orchestrator.handleUserMessage("cli", body.content, attachments);
    return json(result.ok ? 202 : 400, result);
  };

  // Notice (chat-ops spec §4.2): a redacted system message with NO model turn;
  // never media-enabled (a caller must not push files by printing a path).
  const postNotice = async (req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { text?: unknown } | null;
    // A literal JSON `null` body must be a 400 too, not a 500 from the deref.
    if (body === null || typeof body.text !== "string" || body.text.trim().length === 0) return json(400, { error: "invalid_body" });
    const message = orchestrator.postSystemMessage(body.text, { media: false });
    return json(200, { ok: true, messageId: message.id });
  };

  const listMessages = (url: URL): Response => {
    // Same strict `after` parsing as the /ws replay: only non-negative integer literals.
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw === null ? 0 : parseNonNegativeInt(afterRaw);
    if (after === null) return json(400, { error: "invalid_after" });
    const limitRaw = url.searchParams.get("limit");
    let limit: number | undefined;
    if (limitRaw !== null) {
      const parsedLimit = parsePositiveInt(limitRaw);
      if (parsedLimit === null) return json(400, { error: "invalid_limit" });
      limit = parsedLimit;
    }
    const tailRaw = url.searchParams.get("tail");
    const useTail = afterRaw === null && (tailRaw === "1" || tailRaw === "true");
    return json(200, {
      messages: useTail ? listRecentMessages(db, limit) : listMessagesSince(db, after, limit),
    });
  };

  const postApproval = async (approvalId: string, req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { allow?: unknown; source?: unknown; scope?: unknown };
    if (typeof body.allow !== "boolean") return json(400, { error: "invalid_body" });
    let scope: ApprovalScope = "once";
    if (body.scope !== undefined) {
      if (body.scope !== "once" && body.scope !== "session" && body.scope !== "always") {
        return json(400, { error: "invalid_scope" });
      }
      scope = body.scope;
    }
    const source = typeof body.source === "string" && body.source.length > 0 ? body.source : "cli";
    return json(200, orchestrator.resolveApproval(approvalId, body.allow, source, scope));
  };

  const route = async (req: Request, server: Server<WsClientData>): Promise<Response | undefined> => {
    try {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/") {
        if (req.method === "GET") {
          return new Response(renderWebUiHtml(), { status: 200, headers: WEB_UI_HEADERS });
        }
        return methodNotAllowed();
      }

      if (path === "/manifest.webmanifest") {
        if (req.method === "GET") {
          return new Response(renderManifestJson(), {
            status: 200,
            headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" },
          });
        }
        return methodNotAllowed();
      }

      if (path === "/icon.svg") {
        if (req.method === "GET") {
          return new Response(renderAppIconSvg(), {
            status: 200,
            headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" },
          });
        }
        return methodNotAllowed();
      }

      if (path === "/sw.js") {
        if (req.method === "GET") {
          return new Response(renderServiceWorkerJs(), {
            status: 200,
            headers: {
              "content-type": "application/javascript; charset=utf-8",
              "cache-control": "no-cache",
              "service-worker-allowed": "/",
            },
          });
        }
        return methodNotAllowed();
      }

      if (path === "/health") {
        if (req.method === "GET") return json(200, { ok: true });
        return methodNotAllowed();
      }

      if (path === "/ws") {
        if (!isWsAuthorized(req, url)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        // Replay request: validate `after` BEFORE upgrading so bad values get
        // a plain HTTP 400 instead of a doomed socket. Absent => live only.
        const afterRaw = url.searchParams.get("after");
        let after: number | null = null;
        if (afterRaw !== null) {
          const parsed = parseNonNegativeInt(afterRaw);
          if (parsed === null) return json(400, { error: "invalid_after" });
          after = parsed;
        }
        const upgraded = server.upgrade(req, {
          data: { unsubscribe: null, after, merger: null },
        });
        if (!upgraded) return json(500, { error: "upgrade_failed" });
        return undefined;
      }

      if (path === "/api/status") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        return getStatus();
      }

      if (path === "/api/usage") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        return await getUsage(url);
      }

      if (path === "/api/tasks") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method === "GET") return getTasks(url);
        if (req.method === "POST") return await postTask(req);
        return methodNotAllowed();
      }

      if (path === "/api/waves") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method === "GET") {
          return json(200, { waves: listWaves(db) });
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req, maxBodyBytes);
          if (!parsed.ok) return json(parsed.status, { error: parsed.error });
          const raw = parsed.body as { waveId?: unknown; tasks?: unknown } | null;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            return json(400, { error: "invalid_body" });
          }
          if (typeof raw.waveId !== "string" || raw.waveId.trim().length === 0) {
            return json(400, { error: "invalid_wave_id" });
          }
          if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
            return json(400, { error: "invalid_tasks" });
          }
          const currentMeta = opts.getMeta?.() ?? opts.meta;
          const specs: WaveTaskSpec[] = [];
          for (const item of raw.tasks) {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              return json(400, { error: "invalid_task_spec" });
            }
            const t = item as Record<string, unknown>;
            const slug = typeof t.projectSlug === "string" ? t.projectSlug.trim() : "";
            const workflow: TaskWorkflow =
              slug === GENERAL_PROJECT_SLUG
                ? "single-pass"
                : t.workflow === "single-pass" || t.workflow === "gated"
                  ? t.workflow
                  : currentMeta?.executionMode === "single-pass"
                    ? "single-pass"
                    : "gated";
            let branchName: string | undefined;
            if (t.branchName !== undefined && t.branchName !== null) {
              if (typeof t.branchName !== "string") {
                return json(400, { error: "invalid_branch_name" });
              }
              branchName = t.branchName;
            }
            specs.push({
              key: typeof t.key === "string" ? t.key : "",
              title: typeof t.title === "string" ? t.title : "",
              body: typeof t.body === "string" ? t.body : "",
              projectSlug: slug,
              workflow,
              complexity: t.complexity === "complex" ? "complex" : "normal",
              ...(branchName !== undefined ? { branchName } : {}),
              priority: typeof t.priority === "number" && Number.isInteger(t.priority) ? t.priority : 0,
              dependsOn: Array.isArray(t.dependsOn)
                ? t.dependsOn.filter((d): d is string => typeof d === "string")
                : [],
            });
          }
          try {
            const tasks = createWaveTasks(db, raw.waveId, specs);
            wakeDispatcher();
            return json(201, { wave: getWaveSummary(db, raw.waveId.trim()), tasks });
          } catch (err) {
            return json(400, { error: errorMessage(err) });
          }
        }
        return methodNotAllowed();
      }

      const waveCancelMatch = /^\/api\/waves\/([^/]+)\/cancel$/.exec(path);
      if (waveCancelMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        const waveId = decodePathSegment(waveCancelMatch[1]!);
        if (waveId === null) return json(400, { error: "invalid_wave_id" });
        const cancelled = cancelWave(db, waveId, "cli");
        for (const task of cancelled) opts.abortTask?.(task.id);
        return json(200, { wave: getWaveSummary(db, waveId), cancelled });
      }

      const taskActionMatch = /^\/api\/tasks\/([^/]+)\/(retry|cancel|unblock|complete)$/.exec(path);
      if (taskActionMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        const taskId = decodePathSegment(taskActionMatch[1]!);
        if (taskId === null) return json(400, { error: "invalid_id" });
        return await postTaskAction(taskId, taskActionMatch[2] as "retry" | "cancel" | "unblock", req);
      }

      const taskAttemptsMatch = /^\/api\/tasks\/([^/]+)\/attempts$/.exec(path);
      if (taskAttemptsMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        const taskId = decodePathSegment(taskAttemptsMatch[1]!);
        if (taskId === null) return json(400, { error: "invalid_id" });
        if (!getTask(db, taskId)) return notFound();
        return json(200, { attempts: listTaskAttempts(db, taskId) });
      }

      const taskPrMatch = /^\/api\/tasks\/([^/]+)\/pr$/.exec(path);
      if (taskPrMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        const taskId = decodePathSegment(taskPrMatch[1]!);
        if (taskId === null) return json(400, { error: "invalid_id" });
        if (!getTask(db, taskId)) return notFound();
        const parsed = await readJsonBody(req, maxBodyBytes);
        if (!parsed.ok) return json(parsed.status, { error: parsed.error });
        const rawPr = (parsed.body as { prUrl?: unknown } | null)?.prUrl;
        if (rawPr !== null && rawPr !== undefined && typeof rawPr !== "string") {
          return json(400, { error: "invalid_pr_url" });
        }
        try {
          const task = setTaskPrUrl(db, taskId, rawPr ?? null);
          return json(200, { ok: true, task });
        } catch (err) {
          return json(400, { error: errorMessage(err) });
        }
      }

      const taskDiffMatch = /^\/api\/tasks\/([^/]+)\/diff$/.exec(path);
      if (taskDiffMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        const taskId = decodePathSegment(taskDiffMatch[1]!);
        if (taskId === null) return json(400, { error: "invalid_id" });
        return await getTaskDiff(taskId);
      }

      const taskDetailMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (taskDetailMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        const taskId = decodePathSegment(taskDetailMatch[1]!);
        if (taskId === null) return json(400, { error: "invalid_id" });
        return getTaskDetail(taskId);
      }

      if (path === "/api/messages") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method === "POST") return await postMessage(req);
        if (req.method === "GET") return listMessages(url);
        return methodNotAllowed();
      }

      if (path === "/api/notice") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        return await postNotice(req);
      }

      if (path === "/api/reload") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        // The body is never read: the daemon re-reads config.json itself.
        if (opts.reloadConfig === undefined) return json(501, { error: "reload_unavailable" });
        const result = opts.reloadConfig();
        if (!result.ok) return json(400, { ok: false, error: result.error });
        return json(200, result);
      }

      if (path === "/api/cron/reload") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        // The body is never read: the daemon re-reads config.json itself.
        if (opts.reloadCron === undefined) return json(501, { error: "cron_reload_unavailable" });
        const result = opts.reloadCron();
        if (!result.ok) return json(400, { ok: false, error: result.error });
        return json(200, result);
      }

      const approvalMatch = /^\/api\/approvals\/(.+)$/.exec(path);
      if (approvalMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        return await postApproval(decodeURIComponent(approvalMatch[1]!), req);
      }

      const extended = await handleExtendedApiRoute({
        req,
        url,
        pathname: path,
        db,
        api: opts.api,
        maxBodyBytes,
        isAuthorized,
        isMediaAuthorized: isWsAuthorized,
      });
      if (extended !== null) return extended;

      return notFound();
    } catch {
      // Never throw out of fetch.
      return json(500, { error: "internal" });
    }
  };

  const sendFrame = (ws: ServerWebSocket<WsClientData>, frame: unknown): void => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Socket may already be closing; nothing sensible to do.
    }
  };

  const idleTimeout = Math.max(
    10,
    Math.min(255, Math.floor(opts.idleTimeoutSec ?? DEFAULT_HTTP_IDLE_TIMEOUT_SEC)),
  );
  const server = Bun.serve<WsClientData>({
    hostname: host,
    port: opts.port,
    idleTimeout,
    fetch: (req, connection) => route(req, connection),
    websocket: {
      open: (ws) => {
        const after = ws.data.after;
        const merger = after === null ? null : createReplayMerger(after);
        ws.data.merger = merger;
        // cli subscribers do not get their own user messages echoed back.
        // This single forwarding path serves both replay and live phases:
        // while the merger is set, live events buffer locally; afterwards they
        // go straight to the socket.
        ws.data.unsubscribe = orchestrator.subscribe((event) => {
          if (ws.data.merger !== null) {
            ws.data.merger.buffer.push(event);
            return;
          }
          sendFrame(ws, { type: "event", event });
        }, { source: "cli" });

        if (merger === null || after === null) return;

        // Subscribe FIRST (above), then read the persisted window: bun:sqlite
        // is synchronous, so no live event can slip between the two steps —
        // anything emitted later lands in the merger buffer and is flushed
        // after the replay, deduplicated against the replayed watermark.
        // Replayed messages are history: cli echo suppression does not apply.
        const { replayed, live } = merger.finish(listMessagesSince(db, after, REPLAY_DEFAULT_LIMIT));
        for (const message of replayed) {
          sendFrame(ws, { type: "event", event: { type: "message", message } });
        }
        const lastId = replayed.length > 0 ? replayed[replayed.length - 1]!.id : after;
        sendFrame(ws, { type: "replay_done", after, lastId });
        for (const event of live) {
          sendFrame(ws, { type: "event", event });
        }
        // From here on, live events forward directly again.
        ws.data.merger = null;
      },
      message: async (ws, message) => {
        if (typeof message !== "string") {
          sendFrame(ws, { type: "error", error: "invalid_json" });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(message);
        } catch {
          sendFrame(ws, { type: "error", error: "invalid_json" });
          return;
        }
        const frame =
          parsed !== null && typeof parsed === "object"
            ? (parsed as { type?: unknown; content?: unknown; command?: unknown; attachments?: unknown })
            : null;
        // The orchestrator touches SQLite: a failing handler must answer the
        // client with an error frame instead of leaving an unhandled rejection.
        try {
          if (frame !== null && frame.type === "message" && typeof frame.content === "string") {
            let attachments: Attachment[] = [];
            if (frame.attachments !== undefined) {
              const parsedAttachments = parseAttachments(frame.attachments);
              if (parsedAttachments === null) {
                sendFrame(ws, { type: "error", error: "invalid_attachments" });
                return;
              }
              attachments = parsedAttachments;
            }
            const result = await orchestrator.handleUserMessage("cli", frame.content, attachments);
            sendFrame(ws, { type: "result", result });
            return;
          }
          if (frame !== null && frame.type === "command" && typeof frame.command === "string") {
            const result = await orchestrator.handleCommand("cli", frame.command);
            sendFrame(ws, { type: "result", result });
            return;
          }
          if (frame !== null && frame.type === "task.create") {
            const created = createTaskFromPayload(frame as Record<string, unknown>);
            if (!created.ok) {
              sendFrame(ws, { type: "error", error: created.error });
              return;
            }
            sendFrame(ws, { type: "result", result: { ok: true, task: created.task } });
            return;
          }
        } catch (err) {
          try {
            opts.onError?.(err);
          } catch {
            // The listener is diagnostic only; never let it break the reply.
          }
          sendFrame(ws, { type: "error", error: "internal" });
          return;
        }
        sendFrame(ws, { type: "error", error: "invalid_json" });
      },
      close: (ws) => {
        ws.data.unsubscribe?.();
        ws.data.unsubscribe = null;
        ws.data.merger = null;
      },
    },
  });

  const displayHost = host === "[::1]" || host === "::1" ? "[::1]" : host;
  const port = server.port ?? 0;
  let closed = false;

  return {
    port,
    url: `http://${displayHost}:${port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await server.stop(true);
      } catch {
        // Already stopped.
      }
    },
  };
}
