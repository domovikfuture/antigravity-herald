import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Attachment } from "../media";
import { validateExplicitBranchName } from "./worktree";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TaskStatus =
  | "todo"
  | "ready"
  | "in_progress"
  | "waiting_approval"
  | "blocked"
  | "done"
  | "failed"
  | "cancelled";

/** Reserved project slug for non-git / general tasks executed in the hub home without a worktree. */
export const GENERAL_PROJECT_SLUG = "general";

export type TaskWorkflow = "single-pass" | "gated";
export type TaskComplexity = "normal" | "complex";
export type MessageRole = "user" | "assistant" | "system";
export type MessageSource = "cli" | "telegram" | "system" | "cron";

/** Kanban record for one task, mapped from the snake_case `tasks` row. */
export interface TaskRecord {
  id: string;
  title: string;
  body: string;
  projectSlug: string;
  workflow: TaskWorkflow;
  complexity: TaskComplexity;
  waveId: string | null;
  status: TaskStatus;
  priority: number;
  dependsOn: string[];
  acpSessionId: string | null;
  retryAfter: number | null;
  failCount: number;
  resultSummary: string | null;
  errorText: string | null;
  workspacePath: string | null;
  branchName: string | null;
  baseCommit: string | null;
  prUrl: string | null;
  finalDiff: string | null;
  finalCommits: string[];
  worktreePrunedAt: number | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface CreateTaskInput {
  title: string;
  body?: string;
  projectSlug: string;
  workflow: TaskWorkflow;
  complexity?: TaskComplexity;
  waveId?: string | null;
  branchName?: string | null;
  priority?: number;
  dependsOn?: string[];
}

export interface NewMessage {
  taskId?: string | null;
  role: MessageRole;
  source: MessageSource;
  content: string;
  /** Files saved on disk that travel with the message (chat-ops spec §3). */
  attachments?: Attachment[];
}

export interface StoredMessage {
  id: number;
  taskId: string | null;
  role: MessageRole;
  source: MessageSource;
  content: string;
  createdAt: number;
  /** Parsed `attachments_json`; empty for messages without files. */
  attachments: Attachment[];
}

export interface TaskEventRecord {
  id: number;
  taskId: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Row mapping helpers
// ---------------------------------------------------------------------------

interface TaskRow {
  id: string;
  title: string;
  body: string;
  project_slug: string;
  workflow: string;
  complexity?: string;
  wave_id?: string | null;
  status: string;
  priority: number;
  depends_on_json: string;
  acp_session_id: string | null;
  retry_after: number | null;
  fail_count: number;
  result_summary: string | null;
  error_text: string | null;
  workspace_path: string | null;
  branch_name: string | null;
  base_commit: string | null;
  pr_url?: string | null;
  final_diff?: string | null;
  final_commits_json?: string | null;
  worktree_pruned_at?: number | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
}

interface MessageRow {
  id: number;
  task_id: string | null;
  role: string;
  source: string;
  content: string;
  created_at: number;
  attachments_json: string;
}

interface TaskEventRow {
  id: number;
  task_id: string;
  kind: string;
  payload_json: string;
  created_at: number;
}

/** Statuses a task may transition from: everything except `todo` (waiting on dependencies) and the terminal states. */
const ACTIVE_STATUSES = new Set<TaskStatus>(["ready", "in_progress", "waiting_approval", "blocked"]);

function defaultNowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Parses a JSON string column, falling back to `fallback` on corrupt data. */
function parseJson<T>(raw: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed === null ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function parseDependencyIds(raw: string): string[] {
  const parsed = parseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function mapTaskRow(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    projectSlug: row.project_slug,
    workflow: row.workflow as TaskWorkflow,
    complexity: row.complexity === "complex" ? "complex" : "normal",
    waveId: row.wave_id ?? null,
    status: row.status as TaskStatus,
    priority: row.priority,
    dependsOn: parseDependencyIds(row.depends_on_json),
    acpSessionId: row.acp_session_id,
    retryAfter: row.retry_after,
    failCount: row.fail_count,
    resultSummary: row.result_summary,
    errorText: row.error_text,
    workspacePath: row.workspace_path,
    branchName: row.branch_name,
    baseCommit: row.base_commit,
    prUrl: row.pr_url ?? null,
    finalDiff: row.final_diff ?? null,
    finalCommits: parseDependencyIds(row.final_commits_json ?? "[]"),
    worktreePrunedAt: row.worktree_pruned_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapMessageRow(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    taskId: row.task_id,
    role: row.role as MessageRole,
    source: row.source as MessageSource,
    content: row.content,
    createdAt: row.created_at,
    attachments: parseAttachments(row.attachments_json),
  };
}

/** Parses `attachments_json`; a missing or malformed value reads as "no files". */
function parseAttachments(json: string | null | undefined): Attachment[] {
  if (json === undefined || json === null || json.length === 0) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Attachment =>
        item !== null && typeof item === "object" && typeof (item as { path?: unknown }).path === "string",
    );
  } catch {
    return [];
  }
}

/** Appends one audit event for a task (`kind` is free-form; see the task_events comment in db.ts). */
export function insertTaskEvent(
  db: Database,
  taskId: string,
  kind: string,
  payload: Record<string, unknown>,
  now: number,
): void {
  db.run(
    "INSERT INTO task_events (task_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)",
    [taskId, kind, JSON.stringify(payload), now],
  );
}

/** Loads a task for a state transition, throwing when the id does not exist. */
function loadForTransition(db: Database, id: string): TaskRecord {
  const task = getTask(db, id);
  if (!task) throw new Error(`Task not found: ${id}`);
  return task;
}

/** Throws when the task status is not in the active set. */
function requireActive(task: TaskRecord, verb: string): void {
  if (!ACTIVE_STATUSES.has(task.status)) {
    throw new Error(`Task ${task.id} is ${task.status} and cannot ${verb}`);
  }
}

// ---------------------------------------------------------------------------
// Task CRUD
// ---------------------------------------------------------------------------

const WAVE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function normalizeWaveId(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!WAVE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid waveId "${trimmed}" (expected /^[a-z0-9][a-z0-9._-]{0,63}$/i)`);
  }
  return trimmed;
}

/** Creates a task; status is `ready` without dependencies and `todo` otherwise. */
export function createTask(db: Database, input: CreateTaskInput, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const title = input.title.trim();
  if (title.length === 0) throw new Error("Task title must not be empty");
  if (input.projectSlug.trim().length === 0) throw new Error("Project slug must not be empty");
  if (input.workflow !== "single-pass" && input.workflow !== "gated") {
    throw new Error(`Unknown workflow: ${String(input.workflow)}`);
  }
  const waveId = normalizeWaveId(input.waveId);
  const branchName =
    input.branchName !== undefined && input.branchName !== null
      ? validateExplicitBranchName(input.branchName)
      : null;
  const dependsOn = [...new Set(input.dependsOn ?? [])];
  let allDependenciesDone = true;
  for (const depId of dependsOn) {
    const dependency = getTask(db, depId);
    if (!dependency) throw new Error(`Unknown dependency task: ${depId}`);
    if (dependency.status !== "done") allDependenciesDone = false;
  }
  const complexity: TaskComplexity = input.complexity ?? "normal";
  if (complexity !== "normal" && complexity !== "complex") {
    throw new Error(`Unknown complexity: ${String(complexity)}`);
  }
  const id = `t_${randomBytes(6).toString("hex")}`;
  // Dependencies that are already done must not strand the task in `todo`:
  // promotion otherwise only runs when a parent completes later.
  const status: TaskStatus = dependsOn.length > 0 && !allDependenciesDone ? "todo" : "ready";
  const tx = db.transaction(() => {
    db.run(
      `INSERT INTO tasks (id, title, body, project_slug, workflow, complexity, wave_id, branch_name, status, priority, depends_on_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, title, input.body ?? "", input.projectSlug, input.workflow, complexity, waveId, branchName, status, input.priority ?? 0, JSON.stringify(dependsOn), now, now],
    );
    insertTaskEvent(
      db,
      id,
      "created",
      {
        status,
        dependsOn,
        complexity,
        ...(waveId !== null ? { waveId } : {}),
        ...(branchName !== null ? { branchName } : {}),
      },
      now,
    );
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

export interface WaveTaskSpec {
  key: string;
  title: string;
  body?: string;
  projectSlug: string;
  workflow: TaskWorkflow;
  complexity?: TaskComplexity;
  branchName?: string | null;
  priority?: number;
  dependsOn?: string[];
}

export interface WaveSummary {
  waveId: string;
  total: number;
  counts: Record<TaskStatus, number>;
  finished: boolean;
  allDone: boolean;
  tasks: TaskRecord[];
}

/**
 * Atomically creates a dependency DAG wave of tasks, resolving symbolic `key`
 * entries inside `dependsOn` to the generated task IDs. Rejects duplicate keys,
 * unknown references, and cycles before writing any row.
 */
export function createWaveTasks(
  db: Database,
  waveIdRaw: string,
  specs: ReadonlyArray<WaveTaskSpec>,
  nowSec?: number,
): TaskRecord[] {
  const waveId = normalizeWaveId(waveIdRaw);
  if (waveId === null) throw new Error("waveId is required");
  if (specs.length === 0) throw new Error("Wave must contain at least one task");
  const now = nowSec ?? defaultNowSec();

  const byKey = new Map<string, WaveTaskSpec>();
  for (const spec of specs) {
    const key = spec.key.trim();
    if (key.length === 0) throw new Error("Wave task key must not be empty");
    if (byKey.has(key)) throw new Error(`Duplicate wave task key: "${key}"`);
    if (spec.title.trim().length === 0) throw new Error(`Task "${key}" title must not be empty`);
    if (spec.projectSlug.trim().length === 0) throw new Error(`Task "${key}" projectSlug must not be empty`);
    if (spec.workflow !== "single-pass" && spec.workflow !== "gated") {
      throw new Error(`Task "${key}" has unknown workflow: ${String(spec.workflow)}`);
    }
    const complexity = spec.complexity ?? "normal";
    if (complexity !== "normal" && complexity !== "complex") {
      throw new Error(`Task "${key}" has unknown complexity: ${String(complexity)}`);
    }
    if (spec.branchName !== undefined && spec.branchName !== null) {
      validateExplicitBranchName(spec.branchName);
    }
    byKey.set(key, { ...spec, key });
  }

  // Topological sort to detect unknown symbolic keys (when not existing task IDs) and cycles.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const order: string[] = [];
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new Error(`Dependency cycle detected involving "${key}"`);
    visiting.add(key);
    const spec = byKey.get(key)!;
    for (const rawDep of spec.dependsOn ?? []) {
      const dep = rawDep.trim();
      if (byKey.has(dep)) {
        visit(dep);
      } else if (!getTask(db, dep)) {
        throw new Error(`Task "${key}" references unknown dependency "${dep}"`);
      }
    }
    visiting.delete(key);
    visited.add(key);
    order.push(key);
  };
  for (const key of byKey.keys()) visit(key);

  const keyToId = new Map<string, string>();
  const created: TaskRecord[] = [];
  const tx = db.transaction(() => {
    for (const key of order) {
      const spec = byKey.get(key)!;
      const resolvedDeps = [...new Set((spec.dependsOn ?? []).map((d) => keyToId.get(d.trim()) ?? d.trim()))];
      const task = createTask(
        db,
        {
          title: spec.title,
          body: spec.body ?? "",
          projectSlug: spec.projectSlug,
          workflow: spec.workflow,
          complexity: spec.complexity ?? "normal",
          waveId,
          branchName: spec.branchName,
          priority: spec.priority ?? 0,
          dependsOn: resolvedDeps,
        },
        now,
      );
      keyToId.set(key, task.id);
      created.push(task);
    }
  });
  tx();
  return created;
}

/** Computes aggregate counts and terminal status for a wave. */
export function getWaveSummary(db: Database, waveId: string): WaveSummary {
  const tasks = listTasks(db, { waveId });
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
  for (const task of tasks) counts[task.status] += 1;
  const total = tasks.length;
  const finished = total > 0 && counts.done + counts.failed + counts.cancelled === total;
  const allDone = total > 0 && counts.done === total;
  return { waveId, total, counts, finished, allDone, tasks };
}

/** Lists all distinct waves ordered by most recent update descending. */
export function listWaves(db: Database): WaveSummary[] {
  const rows = db
    .query<{ wave_id: string }, []>(
      "SELECT wave_id FROM tasks WHERE wave_id IS NOT NULL GROUP BY wave_id ORDER BY MAX(updated_at) DESC, wave_id ASC",
    )
    .all();
  return rows.map((row) => getWaveSummary(db, row.wave_id));
}

/** Cancels every non-terminal task belonging to `waveId`. */
export function cancelWave(
  db: Database,
  waveId: string,
  source: MessageSource = "cli",
  nowSec?: number,
): TaskRecord[] {
  const tasks = listTasks(db, { waveId });
  const cancelled: TaskRecord[] = [];
  for (const task of tasks) {
    if (CANCELLABLE_STATUSES.has(task.status)) {
      cancelled.push(cancelTask(db, task.id, source, nowSec));
    }
  }
  return cancelled;
}

/** Fetches one task by id, or null when absent. */
export function getTask(db: Database, id: string): TaskRecord | null {
  const row = db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(id);
  return row ? mapTaskRow(row) : null;
}

/** Lists tasks ordered by `priority DESC, created_at ASC, id ASC`, with optional filters. */
export function listTasks(
  db: Database,
  filter?: { status?: TaskStatus; projectSlug?: string; waveId?: string },
): TaskRecord[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter?.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter?.projectSlug !== undefined) {
    clauses.push("project_slug = ?");
    params.push(filter.projectSlug);
  }
  if (filter?.waveId !== undefined) {
    clauses.push("wave_id = ?");
    params.push(filter.waveId);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<TaskRow, (string | number)[]>(`SELECT * FROM tasks${where} ORDER BY priority DESC, created_at ASC, id ASC`)
    .all(...params);
  return rows.map(mapTaskRow);
}

/** Picks the runnable `ready` task (honoring `retry_after`) without mutating state. */
export function pickNextReadyTask(db: Database, nowSec?: number): TaskRecord | null {
  const now = nowSec ?? defaultNowSec();
  const row = db
    .query<TaskRow, [number]>(
      `SELECT * FROM tasks
       WHERE status = 'ready' AND (retry_after IS NULL OR retry_after <= ?)
       ORDER BY priority DESC, created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(now);
  return row ? mapTaskRow(row) : null;
}

// ---------------------------------------------------------------------------
// Task state transitions
// ---------------------------------------------------------------------------

/** Promotes `todo` dependents of `parentId` to `ready` once all their dependencies are `done`. */
function promoteReadyDependents(db: Database, parentId: string, now: number): void {
  const candidates = db
    .query<{ id: string; depends_on_json: string }, []>("SELECT id, depends_on_json FROM tasks WHERE status = 'todo'")
    .all();
  for (const candidate of candidates) {
    const deps = parseDependencyIds(candidate.depends_on_json);
    if (!deps.includes(parentId)) continue;
    const allDone = deps.every((depId) => getTask(db, depId)?.status === "done");
    if (!allDone) continue;
    db.run("UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ?", [now, candidate.id]);
    insertTaskEvent(db, candidate.id, "promoted", { dependencies: deps, triggeredBy: parentId }, now);
  }
}

/** Completes a task and promotes eligible dependents in the same transaction. */
export function completeTask(db: Database, id: string, summary: string, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    requireActive(task, "be completed");
    db.run(
      "UPDATE tasks SET status = 'done', result_summary = ?, completed_at = ?, retry_after = NULL, updated_at = ? WHERE id = ?",
      [summary, now, now, id],
    );
    insertTaskEvent(db, id, "completed", { summary }, now);
    promoteReadyDependents(db, id, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/**
 * Manually completes any non-terminal task (`herald task complete <id>` or Web UI Mark done),
 * cancelling pending approvals and promoting eligible dependent tasks.
 */
export function completeTaskManual(
  db: Database,
  id: string,
  summary?: string,
  source: MessageSource = "cli",
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (!CANCELLABLE_STATUSES.has(task.status)) {
      throw new Error(`Task ${task.id} is ${task.status} and cannot be marked done`);
    }
    const finalSummary = summary?.trim() || task.resultSummary || "Completed manually";
    db.run(
      "UPDATE tasks SET status = 'done', result_summary = ?, error_text = NULL, retry_after = NULL, completed_at = ?, updated_at = ? WHERE id = ?",
      [finalSummary, now, now, id],
    );
    cancelPendingApprovals(db, id, source, now);
    insertTaskEvent(db, id, "completed", { manual: true, from: task.status, source, summary: finalSummary }, now);
    promoteReadyDependents(db, id, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Fails a task; does not promote dependents. */
export function failTask(db: Database, id: string, errorText: string, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    requireActive(task, "fail");
    db.run(
      "UPDATE tasks SET status = 'failed', error_text = ?, completed_at = ?, fail_count = fail_count + 1, retry_after = NULL, updated_at = ? WHERE id = ?",
      [errorText, now, now, id],
    );
    insertTaskEvent(db, id, "failed", { errorText }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Statuses a user may retry from: terminal outcomes plus an open question. */
const RETRYABLE_STATUSES = new Set<TaskStatus>(["failed", "cancelled", "blocked", "done"]);

/** Statuses a user may cancel from: everything that is not terminal yet. */
const CANCELLABLE_STATUSES = new Set<TaskStatus>(["todo", "ready", "in_progress", "waiting_approval", "blocked"]);

/** Cancels every pending approval of `taskId` (resolved_by = source); returns nothing. */
function cancelPendingApprovals(db: Database, taskId: string, source: string, now: number): void {
  db.run(
    "UPDATE approvals SET status = 'cancelled', resolved_by = ?, resolved_at = ? WHERE task_id = ? AND status = 'pending'",
    [source, now, taskId],
  );
}

/** Maximum task body length included verbatim in the worker prompt before explicit truncation. */
export const MAX_WORKER_TASK_BODY_CHARS = 64_000;

/** Maximum task body length included verbatim in the judge prompt before explicit truncation. */
export const MAX_JUDGE_TASK_BODY_CHARS = 32_000;

/**
 * `herald task retry <id>`: moves a task out of a terminal outcome (failed,
 * cancelled, done) or an open question (blocked) back to `ready`, clearing the
 * previous run's session, error, result and timestamps. Logs a `retried`
 * event carrying the previous status.
 */
export function retryTask(
  db: Database,
  id: string,
  source: MessageSource = "cli",
  nowSec?: number,
  feedback?: string,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const trimmedFeedback = feedback?.trim() ?? "";
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (!RETRYABLE_STATUSES.has(task.status)) {
      throw new Error(`Task ${task.id} is ${task.status} and cannot be retried (expected failed|cancelled|blocked|done)`);
    }
    if (trimmedFeedback.length > 0) {
      const nextBody = `${task.body}${task.body.length > 0 ? "\n\n" : ""}---\nRetry feedback:\n${trimmedFeedback}`;
      db.run(
        "UPDATE tasks SET status = 'ready', body = ?, acp_session_id = NULL, retry_after = NULL, result_summary = NULL, error_text = NULL, started_at = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
        [nextBody, now, id],
      );
      insertTaskEvent(db, id, "retried", { from: task.status, source, feedback: trimmedFeedback }, now);
    } else {
      db.run(
        "UPDATE tasks SET status = 'ready', acp_session_id = NULL, retry_after = NULL, result_summary = NULL, error_text = NULL, started_at = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
        [now, id],
      );
      insertTaskEvent(db, id, "retried", { from: task.status, source }, now);
    }
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/**
 * `herald task cancel <id>`: moves a non-terminal task to `cancelled` and
 * cancels its pending approvals. A worker that is already running the task
 * notices at the end of its current turn (its completion is rejected because
 * the task is no longer active). Logs a `cancelled` event.
 */
export function cancelTask(db: Database, id: string, source: MessageSource = "cli", nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (!CANCELLABLE_STATUSES.has(task.status)) {
      throw new Error(`Task ${task.id} is ${task.status} and cannot be cancelled`);
    }
    db.run(
      "UPDATE tasks SET status = 'cancelled', acp_session_id = NULL, retry_after = NULL, completed_at = ?, updated_at = ? WHERE id = ?",
      [now, now, id],
    );
    cancelPendingApprovals(db, id, source, now);
    insertTaskEvent(db, id, "cancelled", { from: task.status, source }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Blocks a task on a question, preserving the existing ACP session id unless a new one is given. */
export function blockTask(
  db: Database,
  id: string,
  question: string,
  acpSessionId?: string | null,
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    requireActive(task, "be blocked");
    const sessionId = typeof acpSessionId === "string" ? acpSessionId : task.acpSessionId;
    db.run(
      "UPDATE tasks SET status = 'blocked', result_summary = ?, acp_session_id = ?, retry_after = NULL, updated_at = ? WHERE id = ?",
      [question, sessionId, now, id],
    );
    insertTaskEvent(db, id, "blocked", { question, acpSessionId: sessionId }, now);
    appendMessage(db, { taskId: id, role: "system", source: "system", content: question }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Unblocks a blocked task back to `ready`, logging the user's answer to the chat. */
export function unblockTask(db: Database, id: string, answer: string, source?: MessageSource, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const resolvedSource: MessageSource = source ?? "cli";
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (task.status !== "blocked") {
      throw new Error(`Task ${task.id} is ${task.status} and cannot be unblocked`);
    }
    db.run(
      "UPDATE tasks SET status = 'ready', result_summary = NULL, retry_after = NULL, updated_at = ? WHERE id = ?",
      [now, id],
    );
    insertTaskEvent(db, id, "unblocked", { answer, source: resolvedSource }, now);
    appendMessage(db, { taskId: id, role: "user", source: resolvedSource, content: answer }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Schedules a quota (429) retry: stays `ready` but becomes runnable only after `now + backoffSec`. */
export function scheduleQuotaRetry(db: Database, id: string, backoffSec: number, nowSec?: number): TaskRecord {
  if (typeof backoffSec !== "number" || !Number.isFinite(backoffSec) || backoffSec < 0) {
    throw new Error(`Invalid backoff seconds: ${String(backoffSec)}`);
  }
  const now = nowSec ?? defaultNowSec();
  const retryAfter = now + backoffSec;
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    requireActive(task, "be rescheduled");
    db.run("UPDATE tasks SET status = 'ready', retry_after = ?, updated_at = ? WHERE id = ?", [retryAfter, now, id]);
    insertTaskEvent(db, id, "quota_retry", { retryAfter, backoffSec }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/**
 * Reconciles tasks left in `in_progress`/`waiting_approval` after a crash or
 * reboot back to `ready`, cancelling their stale pending approvals.
 */
export function recoverInterruptedTasks(db: Database, nowSec?: number): TaskRecord[] {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const interrupted = db
      .query<{ id: string; status: string }, []>(
        "SELECT id, status FROM tasks WHERE status IN ('in_progress', 'waiting_approval') ORDER BY created_at ASC, id ASC",
      )
      .all();
    for (const row of interrupted) {
      db.run("UPDATE tasks SET status = 'ready', retry_after = NULL, updated_at = ? WHERE id = ?", [now, row.id]);
      insertTaskEvent(db, row.id, "recovered", { from: row.status, reason: "recovered after daemon restart" }, now);
    }
    if (interrupted.length > 0) {
      const placeholders = interrupted.map(() => "?").join(", ");
      db.run(
        `UPDATE approvals SET status = 'cancelled', resolved_by = 'system', resolved_at = ?
         WHERE task_id IN (${placeholders}) AND status = 'pending'`,
        [now, ...interrupted.map((row) => row.id)],
      );
    }
    return interrupted.map((row) => getTask(db, row.id) as TaskRecord);
  });
  return tx();
}

// ---------------------------------------------------------------------------
// Messages & events
// ---------------------------------------------------------------------------

/** Appends a message to the unified chat log and returns the stored row. */
export function appendMessage(db: Database, msg: NewMessage, nowSec?: number): StoredMessage {
  const now = nowSec ?? defaultNowSec();
  const taskId = msg.taskId ?? null;
  const attachments = msg.attachments ?? [];
  const result = db.run(
    "INSERT INTO messages (task_id, role, source, content, created_at, attachments_json) VALUES (?, ?, ?, ?, ?, ?)",
    [taskId, msg.role, msg.source, msg.content, now, JSON.stringify(attachments)],
  );
  return {
    id: Number(result.lastInsertRowid),
    taskId,
    role: msg.role,
    source: msg.source,
    content: msg.content,
    createdAt: now,
    attachments,
  };
}

/** Lists messages with `id > afterId` in ascending order (default limit 100). */
export function listMessagesSince(db: Database, afterId: number, limit?: number): StoredMessage[] {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`Invalid message limit: ${String(limit)}`);
  }
  const effectiveLimit = limit ?? 100;
  const rows = db
    .query<MessageRow, [number, number]>("SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?")
    .all(afterId, effectiveLimit);
  return rows.map(mapMessageRow);
}

/** Lists the most recent `limit` messages in ascending id order (default limit 100). */
export function listRecentMessages(db: Database, limit?: number): StoredMessage[] {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`Invalid message limit: ${String(limit)}`);
  }
  const effectiveLimit = limit ?? 100;
  const rows = db
    .query<MessageRow, [number]>(
      "SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
    )
    .all(effectiveLimit);
  return rows.map(mapMessageRow);
}

/** Returns the latest system notice message persisted for `taskId`, or null when absent. */
export function getLatestTaskSystemMessage(db: Database, taskId: string): StoredMessage | null {
  const row = db
    .query<MessageRow, [string]>(
      "SELECT * FROM messages WHERE task_id = ? AND role IN ('system', 'assistant') AND source = 'system' ORDER BY id DESC LIMIT 1",
    )
    .get(taskId);
  return row ? mapMessageRow(row) : null;
}

/** Lists audit events for a task in ascending id order. */
export function listTaskEvents(db: Database, taskId: string): TaskEventRecord[] {
  const rows = db
    .query<TaskEventRow, [string]>("SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC")
    .all(taskId);
  return rows.map((row) => ({
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
  }));
}

export interface TaskMetrics {
  durationSec: number | null;
  judgeRounds: number;
  supervisorAllow: number;
  supervisorDeny: number;
  supervisorEscalate: number;
  approvals: number;
  eventCount: number;
}

/** Computes concise execution metrics for a task from its record and event timeline. */
export function computeTaskMetrics(
  task: TaskRecord,
  events: readonly TaskEventRecord[],
  nowSec = Math.floor(Date.now() / 1000),
): TaskMetrics {
  const endSec =
    task.completedAt ??
    (task.status === "done" || task.status === "failed" || task.status === "cancelled"
      ? task.updatedAt
      : nowSec);
  const durationSec = task.startedAt !== null ? Math.max(0, endSec - task.startedAt) : null;
  let judgeRounds = 0;
  let supervisorAllow = 0;
  let supervisorDeny = 0;
  let supervisorEscalate = 0;
  let approvals = 0;
  for (const ev of events) {
    if (ev.kind === "judge_verdict" || ev.kind === "judge_pass" || ev.kind === "judge_changes_requested") {
      judgeRounds += 1;
    } else if (ev.kind === "supervisor_allow") {
      supervisorAllow += 1;
    } else if (ev.kind === "supervisor_deny") {
      supervisorDeny += 1;
    } else if (ev.kind === "supervisor_escalate") {
      supervisorEscalate += 1;
    } else if (ev.kind === "waiting_approval") {
      approvals += 1;
    }
  }
  return {
    durationSec,
    judgeRounds,
    supervisorAllow,
    supervisorDeny,
    supervisorEscalate,
    approvals,
    eventCount: events.length,
  };
}

export function countTasksStartedSince(db: Database, sinceSec: number): number {
  const row = db
    .query<{ cnt: number }, [number]>(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE started_at IS NOT NULL AND started_at >= ?",
    )
    .get(sinceSec);
  return row?.cnt ?? 0;
}

export interface PermissionAuditEntry {
  id: string;
  source: "supervisor" | "approval";
  taskId: string | null;
  taskTitle: string | null;
  projectSlug: string | null;
  decision: string;
  tool: string;
  reason: string;
  resolvedBy: string | null;
  createdAt: number;
}

/**
 * Lists recent AI supervisor decisions (`task_events` `supervisor_*`) and human
 * approval records (`approvals`), merged newest-first for CLI and Web UI audit logs.
 */
export function listPermissionAudit(
  db: Database,
  opts: { taskId?: string; limit?: number } = {},
): PermissionAuditEntry[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const taskId = opts.taskId?.trim() || null;

  interface SupJoinRow {
    id: number;
    task_id: string;
    kind: string;
    payload_json: string;
    created_at: number;
    task_title: string | null;
    project_slug: string | null;
  }
  const supSql = taskId
    ? `SELECT e.id, e.task_id, e.kind, e.payload_json, e.created_at, t.title AS task_title, t.project_slug
       FROM task_events e LEFT JOIN tasks t ON t.id = e.task_id
       WHERE e.kind IN ('supervisor_allow', 'supervisor_deny', 'supervisor_escalate') AND e.task_id = ?
       ORDER BY e.created_at DESC, e.id DESC LIMIT ?`
    : `SELECT e.id, e.task_id, e.kind, e.payload_json, e.created_at, t.title AS task_title, t.project_slug
       FROM task_events e LEFT JOIN tasks t ON t.id = e.task_id
       WHERE e.kind IN ('supervisor_allow', 'supervisor_deny', 'supervisor_escalate')
       ORDER BY e.created_at DESC, e.id DESC LIMIT ?`;
  const supRows = taskId
    ? db.query<SupJoinRow, [string, number]>(supSql).all(taskId, limit)
    : db.query<SupJoinRow, [number]>(supSql).all(limit);

  interface ApJoinRow {
    id: string;
    task_id: string | null;
    preview: string;
    status: string;
    resolved_by: string | null;
    created_at: number;
    resolved_at: number | null;
    task_title: string | null;
    project_slug: string | null;
  }
  const apSql = taskId
    ? `SELECT a.id, a.task_id, a.preview, a.status, a.resolved_by, a.created_at, a.resolved_at, t.title AS task_title, t.project_slug
       FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id
       WHERE a.task_id = ?
       ORDER BY COALESCE(a.resolved_at, a.created_at) DESC, a.id DESC LIMIT ?`
    : `SELECT a.id, a.task_id, a.preview, a.status, a.resolved_by, a.created_at, a.resolved_at, t.title AS task_title, t.project_slug
       FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id
       ORDER BY COALESCE(a.resolved_at, a.created_at) DESC, a.id DESC LIMIT ?`;
  const apRows = taskId
    ? db.query<ApJoinRow, [string, number]>(apSql).all(taskId, limit)
    : db.query<ApJoinRow, [number]>(apSql).all(limit);

  const merged: PermissionAuditEntry[] = [];
  for (const row of supRows) {
    const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
    const tool =
      typeof payload.title === "string" && payload.title.length > 0
        ? payload.title
        : typeof payload.tool === "string"
          ? payload.tool
          : typeof payload.preview === "string"
            ? payload.preview
            : "tool";
    const reason =
      typeof payload.reason === "string"
        ? payload.reason
        : typeof payload.explanation === "string"
          ? payload.explanation
          : "";
    merged.push({
      id: `ev_${row.id}`,
      source: "supervisor",
      taskId: row.task_id,
      taskTitle: row.task_title,
      projectSlug: row.project_slug,
      decision: row.kind.replace(/^supervisor_/, ""),
      tool,
      reason,
      resolvedBy: "ai-supervisor",
      createdAt: row.created_at,
    });
  }
  for (const row of apRows) {
    merged.push({
      id: row.id,
      source: "approval",
      taskId: row.task_id,
      taskTitle: row.task_title,
      projectSlug: row.project_slug,
      decision: row.status,
      tool: row.preview,
      reason: "",
      resolvedBy: row.resolved_by,
      createdAt: row.resolved_at ?? row.created_at,
    });
  }

  merged.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return merged.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Worker-facing transitions & approval records (kanban/worker, kanban/dispatcher)
// ---------------------------------------------------------------------------

interface ApprovalRow {
  id: string;
  task_id: string | null;
  acp_session_id: string | null;
  tool_call_id: string | null;
  preview: string;
  status: string;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "timeout" | "cancelled";

export interface ApprovalRecord {
  id: string;
  taskId: string;
  acpSessionId: string | null;
  toolCallId: string | null;
  preview: string;
  status: ApprovalStatus;
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

function mapApprovalRow(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    taskId: row.task_id ?? "",
    acpSessionId: row.acp_session_id,
    toolCallId: row.tool_call_id,
    preview: row.preview,
    status: row.status as ApprovalStatus,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

/**
 * Claims a `ready` task for execution: `ready -> in_progress`, sets
 * `started_at` only when currently NULL, clears `retry_after`, and stores the
 * provided workspace/session fields. Throws when the task is not ready.
 */
export function startTask(
  db: Database,
  id: string,
  fields?: {
    acpSessionId?: string | null;
    workspacePath?: string;
    branchName?: string;
    baseCommit?: string;
  },
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (task.status !== "ready") {
      throw new Error(`Task ${task.id} is ${task.status} and cannot be started`);
    }
    const sets: string[] = ["status = 'in_progress'", "retry_after = NULL", "updated_at = ?"];
    const params: (string | number | null)[] = [now];
    if (task.startedAt === null) {
      sets.push("started_at = ?");
      params.push(now);
    }
    if (fields?.acpSessionId !== undefined) {
      sets.push("acp_session_id = ?");
      params.push(fields.acpSessionId);
    }
    if (fields?.workspacePath !== undefined) {
      sets.push("workspace_path = ?");
      params.push(fields.workspacePath);
    }
    if (fields?.branchName !== undefined) {
      sets.push("branch_name = ?");
      params.push(fields.branchName);
    }
    if (fields?.baseCommit !== undefined) {
      sets.push("base_commit = ?");
      params.push(fields.baseCommit);
    }
    db.run(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    insertTaskEvent(db, id, "started", { ...(fields ?? {}) }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** `in_progress -> waiting_approval` while a permission request awaits a human. */
export function markWaitingApproval(db: Database, id: string, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (task.status !== "in_progress") {
      throw new Error(`Task ${task.id} is ${task.status} and cannot wait for approval`);
    }
    db.run("UPDATE tasks SET status = 'waiting_approval', updated_at = ? WHERE id = ?", [now, id]);
    insertTaskEvent(db, id, "waiting_approval", {}, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/**
 * `waiting_approval -> in_progress` after a human decision. Tolerant: when the
 * task is no longer waiting_approval (e.g. blocked or failed meanwhile) this
 * is a no-op returning the current record.
 */
export function resumeTaskFromApproval(
  db: Database,
  id: string,
  decision: "allow" | "deny",
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const task = loadForTransition(db, id);
    if (task.status !== "waiting_approval") return task;
    db.run("UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ?", [now, id]);
    insertTaskEvent(db, id, "approval_resolved", { decision }, now);
    return getTask(db, id) as TaskRecord;
  });
  return tx();
}

/** Stores the resolved workspace (worktree or reused checkout) for a task. */
export function attachTaskWorkspace(
  db: Database,
  id: string,
  fields: { workspacePath: string; branchName: string; baseCommit: string },
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    loadForTransition(db, id);
    db.run(
      "UPDATE tasks SET workspace_path = ?, branch_name = ?, base_commit = ?, updated_at = ? WHERE id = ?",
      [fields.workspacePath, fields.branchName, fields.baseCommit, now, id],
    );
    insertTaskEvent(db, id, "worktree_ready", { ...fields }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Stores (or clears) the task's ACP session id for later `session/load`. */
export function setTaskSessionId(db: Database, id: string, acpSessionId: string | null, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    loadForTransition(db, id);
    db.run("UPDATE tasks SET acp_session_id = ?, updated_at = ? WHERE id = ?", [acpSessionId, now, id]);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Inserts a pending approval row; the preview must already be redacted. */
export function createApprovalRecord(
  db: Database,
  input: {
    id?: string;
    /** Hub approvals have no Kanban task and store NULL here. */
    taskId: string | null;
    acpSessionId?: string | null;
    toolCallId?: string | null;
    preview: string;
  },
  nowSec?: number,
): ApprovalRecord {
  const now = nowSec ?? defaultNowSec();
  const id = input.id ?? `a_${randomBytes(6).toString("hex")}`;
  db.run(
    "INSERT INTO approvals (id, task_id, acp_session_id, tool_call_id, preview, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
    [id, input.taskId ?? null, input.acpSessionId ?? null, input.toolCallId ?? null, input.preview, now],
  );
  return getApprovalRecord(db, id) as ApprovalRecord;
}

/** Fetches one approval record by id, or null when absent. */
export function getApprovalRecord(db: Database, id: string): ApprovalRecord | null {
  const row = db.query<ApprovalRow, [string]>("SELECT * FROM approvals WHERE id = ?").get(id);
  return row ? mapApprovalRow(row) : null;
}

/**
 * Resolves a pending approval; returns null when the id is unknown or the row
 * is no longer pending so the caller can detect duplicate resolutions.
 */
export function resolveApprovalRecord(
  db: Database,
  id: string,
  status: "approved" | "denied" | "timeout",
  resolvedBy: string,
  nowSec?: number,
): ApprovalRecord | null {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    const existing = getApprovalRecord(db, id);
    if (!existing || existing.status !== "pending") return null;
    db.run(
      "UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
      [status, resolvedBy, now, id],
    );
    return getApprovalRecord(db, id);
  });
  return tx();
}

/** Lists all pending approvals in ascending creation order (`id` tiebreaker). */
export function listPendingApprovals(db: Database): ApprovalRecord[] {
  const rows = db
    .query<ApprovalRow, []>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC, id ASC")
    .all();
  return rows.map(mapApprovalRow);
}

// ---------------------------------------------------------------------------
// PR URL, diff snapshots, task attempts, and analytics (v0.9.0)
// ---------------------------------------------------------------------------

export const MAX_SAVED_DIFF_CHARS = 120_000;

/** Strictly validates that a URL uses http: or https: (prevents javascript: XSS). */
export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Sets or clears a task's pull/merge request URL. */
export function setTaskPrUrl(
  db: Database,
  id: string,
  prUrl: string | null,
  nowSec?: number,
): TaskRecord {
  const cleaned = prUrl === null ? null : prUrl.trim();
  if (cleaned !== null && cleaned.length > 0 && !isValidHttpUrl(cleaned)) {
    throw new Error(`Invalid PR URL (must be http:// or https://): ${prUrl}`);
  }
  const value = cleaned === null || cleaned.length === 0 ? null : cleaned;
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    loadForTransition(db, id);
    db.run("UPDATE tasks SET pr_url = ?, updated_at = ? WHERE id = ?", [value, now, id]);
    insertTaskEvent(db, id, "pr_linked", { prUrl: value }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Saves a redacted diff and commit list snapshot for a task (survives worktree GC). */
export function saveTaskDiffSnapshot(
  db: Database,
  id: string,
  snapshot: { diff: string; commits: string[]; prunedAt?: number },
  nowSec?: number,
): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const cappedDiff =
    snapshot.diff.length > MAX_SAVED_DIFF_CHARS
      ? `${snapshot.diff.slice(0, MAX_SAVED_DIFF_CHARS)}\n... [truncated]`
      : snapshot.diff;
  const commitsJson = JSON.stringify(snapshot.commits);
  const tx = db.transaction(() => {
    loadForTransition(db, id);
    if (snapshot.prunedAt !== undefined) {
      db.run(
        "UPDATE tasks SET final_diff = ?, final_commits_json = ?, worktree_pruned_at = ?, updated_at = ? WHERE id = ?",
        [cappedDiff, commitsJson, snapshot.prunedAt, now, id],
      );
    } else {
      db.run(
        "UPDATE tasks SET final_diff = ?, final_commits_json = ?, updated_at = ? WHERE id = ?",
        [cappedDiff, commitsJson, now, id],
      );
    }
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

/** Marks a task's worktree as pruned from disk. */
export function markTaskWorktreePruned(db: Database, id: string, nowSec?: number): TaskRecord {
  const now = nowSec ?? defaultNowSec();
  const tx = db.transaction(() => {
    loadForTransition(db, id);
    db.run("UPDATE tasks SET worktree_pruned_at = ?, updated_at = ? WHERE id = ?", [now, now, id]);
    insertTaskEvent(db, id, "worktree_pruned", { prunedAt: now }, now);
  });
  tx();
  return getTask(db, id) as TaskRecord;
}

export type TaskAttemptKind = "worker" | "judge" | "finalizer";

export interface TaskAttemptRecord {
  id: number;
  taskId: string;
  kind: TaskAttemptKind;
  attempt: number;
  model: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  verdict: string | null;
  summary: string | null;
}

interface TaskAttemptRow {
  id: number;
  task_id: string;
  kind: string;
  attempt: number;
  model: string | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  verdict: string | null;
  summary: string | null;
}

function mapTaskAttemptRow(row: TaskAttemptRow): TaskAttemptRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind as TaskAttemptKind,
    attempt: row.attempt,
    model: row.model,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    verdict: row.verdict,
    summary: row.summary,
  };
}

/** Inserts an in-flight task attempt row and returns its row id. */
export function recordTaskAttemptStart(
  db: Database,
  input: { taskId: string; kind: TaskAttemptKind; attempt: number; model?: string | null; startedAt?: number },
): number {
  const startedAt = input.startedAt ?? defaultNowSec();
  const model = input.model && input.model.trim().length > 0 ? input.model.trim() : null;
  const result = db.run(
    "INSERT INTO task_attempts (task_id, kind, attempt, model, started_at) VALUES (?, ?, ?, ?, ?)",
    [input.taskId, input.kind, input.attempt, model, startedAt],
  );
  return Number(result.lastInsertRowid);
}

/** Completes a task attempt row with finish time, duration, verdict, and short summary. */
export function finishTaskAttempt(
  db: Database,
  attemptId: number,
  input: { finishedAt?: number; durationMs?: number | null; verdict?: string | null; summary?: string | null },
): void {
  const finishedAt = input.finishedAt ?? defaultNowSec();
  const summary = input.summary === undefined || input.summary === null ? null : input.summary.slice(0, 500);
  db.run(
    "UPDATE task_attempts SET finished_at = ?, duration_ms = ?, verdict = ?, summary = ? WHERE id = ?",
    [finishedAt, input.durationMs ?? null, input.verdict ?? null, summary, attemptId],
  );
}

/** Lists all recorded worker/judge/finalizer attempts for a task in chronological order. */
export function listTaskAttempts(db: Database, taskId: string): TaskAttemptRecord[] {
  const table = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_attempts'")
    .get();
  if (!table) return [];
  const rows = db
    .query<TaskAttemptRow, [string]>("SELECT * FROM task_attempts WHERE task_id = ? ORDER BY id ASC")
    .all(taskId);
  return rows.map(mapTaskAttemptRow);
}

export interface AnalyticsSnapshot {
  days: number;
  since: number;
  totals: {
    total: number;
    done: number;
    failed: number;
    blocked: number;
    cancelled: number;
    inProgress: number;
    ready: number;
    prCount: number;
  };
  daily: Array<{ date: string; done: number; failed: number; blocked: number }>;
  waves: { total: number; completed: number; active: number };
  judge: {
    totalTasksJudged: number;
    firstPassCount: number;
    firstPassRatePct: number | null;
    totalJudgeRounds: number;
    avgRounds: number | null;
  };
  durations: {
    avgTaskSec: number | null;
    medianTaskSec: number | null;
    sampleCount: number;
  };
  approvals: {
    total: number;
    approved: number;
    denied: number;
    topReasons: Array<{ label: string; count: number }>;
  };
  byProject: Array<{
    projectSlug: string;
    done: number;
    failed: number;
    blocked: number;
    prCount: number;
    avgDurationSec: number | null;
  }>;
  byModel: Array<{
    model: string;
    attempts: number;
    okCount: number;
    failCount: number;
    avgDurationSec: number | null;
  }>;
}

function utcDayKey(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

function normalizeApprovalLabel(preview: string): string {
  const firstLine = (preview.split(/\r?\n/)[0] ?? "").trim();
  if (firstLine.length === 0) return "(unknown)";
  // Strip any leading command args after common path/command tokens for cleaner grouping
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > 60 ? `${compact.slice(0, 57)}...` : compact;
}

/** Computes operational analytics for the Web UI over a rolling UTC day window. */
export function getAnalyticsSnapshot(
  db: Database,
  opts?: { days?: number; now?: number },
): AnalyticsSnapshot {
  const rawDays = opts?.days ?? 7;
  const days = Math.max(1, Math.min(90, Math.floor(Number.isFinite(rawDays) ? rawDays : 7)));
  const now = opts?.now ?? defaultNowSec();
  const todayUtcMs = Date.UTC(
    new Date(now * 1000).getUTCFullYear(),
    new Date(now * 1000).getUTCMonth(),
    new Date(now * 1000).getUTCDate(),
  );
  const since = Math.floor(todayUtcMs / 1000) - (days - 1) * 86_400;

  const dailyMap = new Map<string, { date: string; done: number; failed: number; blocked: number }>();
  for (let i = 0; i < days; i++) {
    const key = utcDayKey(since + i * 86_400);
    dailyMap.set(key, { date: key, done: 0, failed: 0, blocked: 0 });
  }

  const allTasks = db
    .query<
      {
        id: string;
        project_slug: string;
        status: string;
        wave_id: string | null;
        pr_url: string | null;
        created_at: number;
        updated_at: number;
        started_at: number | null;
        completed_at: number | null;
      },
      []
    >("SELECT id, project_slug, status, wave_id, pr_url, created_at, updated_at, started_at, completed_at FROM tasks")
    .all();

  const totals = {
    total: 0,
    done: 0,
    failed: 0,
    blocked: 0,
    cancelled: 0,
    inProgress: 0,
    ready: 0,
    prCount: 0,
  };
  const durationsSec: number[] = [];
  const waveStatuses = new Map<string, string[]>();
  const projectMap = new Map<
    string,
    { done: number; failed: number; blocked: number; prCount: number; durSum: number; durCount: number }
  >();

  for (const task of allTasks) {
    if (task.status === "in_progress" || task.status === "waiting_approval") totals.inProgress++;
    if (task.status === "ready" || task.status === "todo") totals.ready++;

    if (task.wave_id !== null && task.wave_id.length > 0) {
      const list = waveStatuses.get(task.wave_id) ?? [];
      list.push(task.status);
      waveStatuses.set(task.wave_id, list);
    }

    const refTime = task.completed_at ?? task.updated_at;
    if (refTime < since && task.created_at < since) continue;
    totals.total++;
    const projEntry = projectMap.get(task.project_slug) ?? {
      done: 0,
      failed: 0,
      blocked: 0,
      prCount: 0,
      durSum: 0,
      durCount: 0,
    };
    if (task.pr_url !== null && task.pr_url.length > 0) {
      totals.prCount++;
      projEntry.prCount++;
    }

    if (task.status === "done") {
      totals.done++;
      projEntry.done++;
      const bucket = dailyMap.get(utcDayKey(task.completed_at ?? task.updated_at));
      if (bucket) bucket.done++;
      if (task.started_at !== null && task.completed_at !== null && task.completed_at >= task.started_at) {
        const dur = task.completed_at - task.started_at;
        durationsSec.push(dur);
        projEntry.durSum += dur;
        projEntry.durCount++;
      }
    } else if (task.status === "failed") {
      totals.failed++;
      projEntry.failed++;
      const bucket = dailyMap.get(utcDayKey(task.updated_at));
      if (bucket) bucket.failed++;
    } else if (task.status === "blocked") {
      totals.blocked++;
      projEntry.blocked++;
      const bucket = dailyMap.get(utcDayKey(task.updated_at));
      if (bucket) bucket.blocked++;
    } else if (task.status === "cancelled") {
      totals.cancelled++;
    }
    projectMap.set(task.project_slug, projEntry);
  }

  let wavesCompleted = 0;
  let wavesActive = 0;
  for (const statuses of waveStatuses.values()) {
    const allTerminal = statuses.every((s) => s === "done" || s === "cancelled" || s === "failed");
    if (allTerminal) wavesCompleted++;
    else wavesActive++;
  }

  // Judge first-pass rate from task_attempts
  let totalTasksJudged = 0;
  let firstPassCount = 0;
  let totalJudgeRounds = 0;
  const hasAttempts =
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_attempts'")
      .get() !== null;
  if (hasAttempts) {
    const judgeRows = db
      .query<{ task_id: string; attempt: number; verdict: string | null }, [number]>(
        "SELECT task_id, attempt, verdict FROM task_attempts WHERE kind = 'judge' AND started_at >= ? ORDER BY task_id, id",
      )
      .all(since);
    const byTask = new Map<string, Array<{ attempt: number; verdict: string | null }>>();
    for (const row of judgeRows) {
      totalJudgeRounds++;
      const list = byTask.get(row.task_id) ?? [];
      list.push({ attempt: row.attempt, verdict: row.verdict });
      byTask.set(row.task_id, list);
    }
    totalTasksJudged = byTask.size;
    for (const list of byTask.values()) {
      const first = list[0];
      if (first && (first.verdict ?? "").toUpperCase() === "PASS") {
        firstPassCount++;
      }
    }
  }

  let avgTaskSec: number | null = null;
  let medianTaskSec: number | null = null;
  if (durationsSec.length > 0) {
    durationsSec.sort((a, b) => a - b);
    const sum = durationsSec.reduce((acc, v) => acc + v, 0);
    avgTaskSec = Math.round(sum / durationsSec.length);
    const mid = Math.floor(durationsSec.length / 2);
    medianTaskSec =
      durationsSec.length % 2 === 1
        ? durationsSec[mid]!
        : Math.round((durationsSec[mid - 1]! + durationsSec[mid]!) / 2);
  }

  const approvalRows = db
    .query<{ status: string; preview: string }, [number]>(
      "SELECT status, preview FROM approvals WHERE created_at >= ?",
    )
    .all(since);
  let approved = 0;
  let denied = 0;
  const reasonCounts = new Map<string, number>();
  for (const row of approvalRows) {
    if (row.status === "approved") approved++;
    else if (row.status === "denied") denied++;
    const label = normalizeApprovalLabel(row.preview);
    reasonCounts.set(label, (reasonCounts.get(label) ?? 0) + 1);
  }
  const topReasons = Array.from(reasonCounts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 8);

  const byProject = Array.from(projectMap.entries())
    .map(([projectSlug, p]) => ({
      projectSlug,
      done: p.done,
      failed: p.failed,
      blocked: p.blocked,
      prCount: p.prCount,
      avgDurationSec: p.durCount > 0 ? Math.round(p.durSum / p.durCount) : null,
    }))
    .sort((a, b) => b.done + b.failed + b.blocked - (a.done + a.failed + a.blocked) || a.projectSlug.localeCompare(b.projectSlug))
    .slice(0, 8);

  const modelMap = new Map<
    string,
    { attempts: number; okCount: number; failCount: number; durMsSum: number; durCount: number }
  >();
  if (hasAttempts) {
    const attemptRows = db
      .query<{ model: string | null; verdict: string | null; duration_ms: number | null }, [number]>(
        "SELECT model, verdict, duration_ms FROM task_attempts WHERE started_at >= ?",
      )
      .all(since);
    for (const row of attemptRows) {
      const model = row.model?.trim() || "(default)";
      const entry = modelMap.get(model) ?? { attempts: 0, okCount: 0, failCount: 0, durMsSum: 0, durCount: 0 };
      entry.attempts++;
      const v = (row.verdict ?? "").trim();
      const vUp = v.toUpperCase();
      if (vUp === "PASS" || v === "ok") {
        entry.okCount++;
      } else if (
        vUp === "CHANGES_REQUESTED" ||
        v === "failed" ||
        v === "timeout" ||
        v === "quota" ||
        v.startsWith("exit_")
      ) {
        entry.failCount++;
      }
      if (typeof row.duration_ms === "number" && Number.isFinite(row.duration_ms) && row.duration_ms >= 0) {
        entry.durMsSum += row.duration_ms;
        entry.durCount++;
      }
      modelMap.set(model, entry);
    }
  }
  const byModel = Array.from(modelMap.entries())
    .map(([model, m]) => ({
      model,
      attempts: m.attempts,
      okCount: m.okCount,
      failCount: m.failCount,
      avgDurationSec: m.durCount > 0 ? Math.round(m.durMsSum / m.durCount / 1000) : null,
    }))
    .sort((a, b) => b.attempts - a.attempts || a.model.localeCompare(b.model))
    .slice(0, 8);

  return {
    days,
    since,
    totals,
    daily: Array.from(dailyMap.values()),
    waves: { total: waveStatuses.size, completed: wavesCompleted, active: wavesActive },
    judge: {
      totalTasksJudged,
      firstPassCount,
      firstPassRatePct: totalTasksJudged > 0 ? Math.round((firstPassCount / totalTasksJudged) * 100) : null,
      totalJudgeRounds,
      avgRounds: totalTasksJudged > 0 ? Math.round((totalJudgeRounds / totalTasksJudged) * 10) / 10 : null,
    },
    durations: { avgTaskSec, medianTaskSec, sampleCount: durationsSec.length },
    approvals: { total: approvalRows.length, approved, denied, topReasons },
    byProject,
    byModel,
  };
}
