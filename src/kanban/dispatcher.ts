// Kanban dispatcher (spec sections 5.3 and 5.6): polls the ready queue,
// enforces maxInProgress, runs startup recovery, and owns the shared
// ApprovalBroker so CLI/Telegram resolutions reach the waiting worker turn.

import type { Database } from "bun:sqlite";
import type { AppConfig } from "../config";
import { redactSecrets } from "../redact";
import {
  appendMessage,
  failTask,
  getTask,
  pickNextReadyTask,
  recoverInterruptedTasks,
  startTask,
  type StoredMessage,
  type TaskRecord,
} from "./state";
import type { ApprovalScope, PermissionRuleSpec } from "../acp/permissions";
import { ApprovalBroker, type ApprovalPending, type ApprovalResolveResult, type PipelineOutcome, type TaskActivityEvent } from "./worker";
import { errorMessage } from "../util";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DispatcherDeps {
  db: Database;
  config: AppConfig;
  secrets: string[];
  pipeline: (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<PipelineOutcome | void>;
  /** Optional quota-budget gate checked before claiming the next ready task. */
  checkQuotaGate?: () => Promise<{ allow: boolean; reason?: string }>;
  /** Optional transition callback fired once when quota gate pauses or resumes dispatch. */
  onQuotaGateChange?: (paused: boolean, reason?: string) => void;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Default 1000 ms. */
  pollIntervalMs?: number;
}

export type DispatcherEvent =
  | { type: "recovered"; tasks: TaskRecord[]; message?: StoredMessage }
  | { type: "task_started"; task: TaskRecord }
  | { type: "task_finished"; task: TaskRecord; outcome: PipelineOutcome | void }
  | { type: "task_activity"; activity: TaskActivityEvent }
  | { type: "approval_needed"; approval: ApprovalPending }
  | {
      type: "approval_resolved";
      approvalId: string;
      allowed: boolean;
      resolvedBy: string;
      scope: ApprovalScope;
      taskId: string | null;
    };

interface Inflight {
  controller: AbortController;
  promise: Promise<void>;
}

// ---------------------------------------------------------------------------
// KanbanDispatcher
// ---------------------------------------------------------------------------

const STOP_SETTLE_TIMEOUT_MS = 10_000;
const MAX_ACTIVITY_PER_TASK = 100;
const MAX_TRACKED_ACTIVITY_TASKS = 20;

export class KanbanDispatcher {
  readonly approvals: ApprovalBroker;

  /** Optional event listener; exceptions thrown by it are swallowed. */
  onEvent?: (event: DispatcherEvent) => void;

  /**
   * Optional error listener for a failed poll tick (e.g. SQLITE_BUSY past
   * busy_timeout): the loop survives the failure and keeps polling, so the
   * daemon never silently stops dispatching. Exceptions are swallowed.
   */
  onError?: (err: unknown) => void;

  private readonly deps: DispatcherDeps;
  private secrets: string[];
  private readonly explicitMaxInProgress?: number;
  private maxInProgress: number;
  private readonly pollIntervalMs: number;
  private running = false;
  private stopping = false;
  private loopPromise: Promise<void> | null = null;
  private readonly inflight = new Map<string, Inflight>();
  private readonly activityByTask = new Map<string, TaskActivityEvent[]>();
  private readonly emittedApprovals = new Set<string>();
  private wakeRequested = false;
  private wakeDeferred: { promise: Promise<void>; resolve: () => void } | null = null;
  private quotaPaused = false;

  constructor(deps: DispatcherDeps, options?: { maxInProgress?: number }) {
    this.deps = deps;
    this.secrets = [...deps.secrets];
    this.explicitMaxInProgress = options?.maxInProgress;
    this.maxInProgress = Math.max(1, options?.maxInProgress ?? deps.config.runtime.maxInProgress);
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    this.approvals = new ApprovalBroker(deps.db, this.secrets, deps.now);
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
  }

  /** Updates the live secret values used by the dispatcher and its approval broker. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets];
    this.approvals.updateSecrets(this.secrets);
  }

  /** Updates the live config used by the dispatcher (maxInProgress when not overridden). */
  updateConfig(nextConfig: AppConfig): void {
    if (this.explicitMaxInProgress === undefined) {
      this.maxInProgress = Math.max(1, nextConfig.runtime.maxInProgress);
    }
  }

  /** Whether the poll/wake loop is running. */
  get isRunning(): boolean {
    return this.running;
  }

  /** Number of pipelines currently in flight. */
  get inProgress(): number {
    return this.inflight.size;
  }

  /**
   * Runs `recoverInterruptedTasks`, announces the recovery in the unified
   * chat, starts the poll/wake loop, and returns the recovered tasks.
   */
  async start(): Promise<TaskRecord[]> {
    const now = this.nowSec();
    const recovered = recoverInterruptedTasks(this.deps.db, now);
    if (recovered.length > 0) {
      const content = redactSecrets(
        `Recovered ${recovered.length} task(s) after daemon restart`,
        this.secrets,
      );
      const message = appendMessage(this.deps.db, { taskId: null, role: "system", source: "system", content }, now);
      this.emit({ type: "recovered", tasks: recovered, message });
    }
    if (!this.running) {
      this.running = true;
      this.loopPromise = this.loop();
    }
    return recovered;
  }

  /** Re-checks the queue immediately; idempotent and safe before start(). */
  wake(): void {
    this.wakeRequested = true;
    const deferred = this.wakeDeferred;
    if (deferred !== null) {
      this.wakeDeferred = null;
      this.wakeRequested = false;
      deferred.resolve();
    }
  }

  /** Stops the loop, aborts in-flight pipelines, cancels pending approvals. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.wake();
    for (const entry of this.inflight.values()) {
      entry.controller.abort();
    }
    this.approvals.cancelAll();
    const promises = [...this.inflight.values()].map((entry) => entry.promise);
    if (promises.length > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_SETTLE_TIMEOUT_MS);
      });
      await Promise.race([Promise.allSettled(promises), bounded]);
      if (timer !== null) clearTimeout(timer);
    }
    if (this.loopPromise !== null) {
      try {
        await this.loopPromise;
      } catch {
        // The loop never throws.
      }
      this.loopPromise = null;
    }
    this.stopping = false;
  }

  /** Aborts a single in-flight task without stopping the dispatcher. */
  abortTask(taskId: string): boolean {
    const entry = this.inflight.get(taskId);
    if (entry === undefined) return false;
    entry.controller.abort();
    return true;
  }

  /** Stores one live activity event in the bounded per-task ring buffer and broadcasts it. */
  recordActivity(activity: TaskActivityEvent): void {
    let list = this.activityByTask.get(activity.taskId);
    if (list === undefined) {
      if (this.activityByTask.size >= MAX_TRACKED_ACTIVITY_TASKS) {
        const oldestKey = this.activityByTask.keys().next().value;
        if (oldestKey !== undefined) this.activityByTask.delete(oldestKey);
      }
      list = [];
      this.activityByTask.set(activity.taskId, list);
    }
    list.push(activity);
    if (list.length > MAX_ACTIVITY_PER_TASK) {
      list.splice(0, list.length - MAX_ACTIVITY_PER_TASK);
    }
    this.emit({ type: "task_activity", activity });
  }

  /** Returns a shallow copy of buffered live activity events for a task. */
  getTaskActivity(taskId: string): TaskActivityEvent[] {
    const list = this.activityByTask.get(taskId);
    return list === undefined ? [] : [...list];
  }

  /** Returns the latest phase, most recent tool call summary, and last activity timestamp for a task. */
  getActiveTaskSummary(
    taskId: string,
  ): { phase: string; lastTool: string | null; lastActivityAt: number } | null {
    const list = this.activityByTask.get(taskId);
    if (list === undefined || list.length === 0) return null;
    const latest = list[list.length - 1]!;
    let lastTool: string | null = null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const event = list[i]!;
      if (event.kind === "tool_call") {
        lastTool = event.summary;
        break;
      }
    }
    return {
      phase: latest.phase,
      lastTool,
      lastActivityAt: latest.timestamp,
    };
  }

  /** Delegates to the shared broker (first resolution wins). */
  resolveApproval(
    approvalId: string,
    allow: boolean,
    source?: string,
    scope: ApprovalScope = "once",
  ): ApprovalResolveResult {
    return this.approvals.resolve(approvalId, allow, source, scope);
  }

  /** Returns in-memory approval metadata (`reason`, `supervisorReason`, `suggestedRule`) if still pending. */
  getPendingApprovalMeta(
    approvalId: string,
  ): {
    reason?: string;
    supervisorReason?: string;
    suggestedRule?: PermissionRuleSpec | null;
    title?: string;
    kind?: "tool" | "question";
  } | null {
    return this.approvals.getPendingMeta(approvalId);
  }

  // ------------------------------------------------------------------ events

  private emit(event: DispatcherEvent): void {
    const listener = this.onEvent;
    if (listener === undefined) return;
    try {
      listener(event);
    } catch {
      // A broken consumer listener must never break the dispatcher.
    }
  }

  private handlePendingChange(list: ApprovalPending[]): void {
    for (const pending of list) {
      if (this.emittedApprovals.has(pending.approvalId)) continue;
      this.emittedApprovals.add(pending.approvalId);
      this.emit({ type: "approval_needed", approval: pending });
    }
  }

  /** Reports a failed poll tick; a broken listener must never break the loop. */
  private handleError(err: unknown): void {
    const listener = this.onError;
    if (listener === undefined) return;
    try {
      listener(err);
    } catch {
      // Swallowed: the loop keeps running regardless.
    }
  }

  private nowSec(): number {
    return Math.floor((this.deps.now ?? (() => Date.now() / 1000))());
  }

  // -------------------------------------------------------------------- loop

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        let startedAny = false;
        while (this.running && this.inflight.size < this.maxInProgress) {
          if (this.deps.checkQuotaGate !== undefined) {
            const gate = await this.deps.checkQuotaGate();
            if (!gate.allow) {
              if (!this.quotaPaused) {
                this.quotaPaused = true;
                try {
                  this.deps.onQuotaGateChange?.(true, gate.reason);
                } catch {
                  // Swallowed.
                }
              }
              break;
            }
            if (this.quotaPaused) {
              this.quotaPaused = false;
              try {
                this.deps.onQuotaGateChange?.(false);
              } catch {
                // Swallowed.
              }
            }
          }
          const task = pickNextReadyTask(this.deps.db, this.nowSec());
          if (task === null) break;
          startTask(this.deps.db, task.id, undefined, this.nowSec());
          const started = getTask(this.deps.db, task.id) ?? task;
          const controller = new AbortController();
          const promise = this.runOne(started, controller);
          this.inflight.set(task.id, { controller, promise });
          this.emit({ type: "task_started", task: started });
          startedAny = true;
        }
        if (!this.running) break;
        if (!startedAny) {
          await this.waitForWakeOrPoll();
        }
      } catch (err) {
        // A transient database failure (SQLITE_BUSY past busy_timeout, a
        // closed connection during shutdown) must not reject the loop
        // promise and silently stop the dispatcher: report it and retry on
        // the next poll.
        if (!this.running) break;
        this.handleError(err);
        await this.waitForWakeOrPoll();
      }
    }
  }

  /** Runs one pipeline to settlement, emitting task_finished afterwards. */
  private async runOne(started: TaskRecord, controller: AbortController): Promise<void> {
    try {
      const outcome = await this.deps.pipeline(started, { signal: controller.signal });
      const fresh = getTask(this.deps.db, started.id) ?? started;
      this.emit({ type: "task_finished", task: fresh, outcome });
    } catch (err) {
      let currentBeforeFail: TaskRecord | null = null;
      if (!this.stopping) {
        try {
          currentBeforeFail = getTask(this.deps.db, started.id);
        } catch {
          // Closed database during teardown.
        }
      }
      if (!this.stopping && !controller.signal.aborted && currentBeforeFail?.status !== "cancelled") {
        try {
          failTask(this.deps.db, started.id, redactSecrets(errorMessage(err), this.secrets), this.nowSec());
        } catch {
          // Terminal states reject failTask; the event below still fires.
        }
      }
      let fresh: TaskRecord = started;
      if (!this.stopping) {
        try {
          fresh = getTask(this.deps.db, started.id) ?? started;
        } catch {
          // Closed database during teardown.
        }
      }
      const stoppedOutcome: PipelineOutcome =
        controller.signal.aborted || fresh.status === "cancelled"
          ? { kind: "stopped", reason: "aborted" }
          : { kind: "failed", reason: errorMessage(err) };
      this.emit({
        type: "task_finished",
        task: fresh,
        outcome: stoppedOutcome,
      });
    } finally {
      this.inflight.delete(started.id);
      this.wake(); // a slot freed: re-check the queue immediately
    }
  }

  /** Sleeps until wake() or pollIntervalMs, whichever comes first. */
  private async waitForWakeOrPoll(): Promise<void> {
    if (this.wakeRequested) {
      this.wakeRequested = false;
      return;
    }
    let resolveWait!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    this.wakeDeferred = { promise, resolve: resolveWait };
    const timer = setTimeout(resolveWait, this.pollIntervalMs);
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.wakeDeferred = null;
      this.wakeRequested = false;
    }
  }
}
