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
import { ApprovalBroker, type ApprovalPending, type PipelineOutcome } from "./worker";
import { errorMessage } from "../util";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DispatcherDeps {
  db: Database;
  config: AppConfig;
  secrets: string[];
  pipeline: (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<PipelineOutcome | void>;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Default 1000 ms. */
  pollIntervalMs?: number;
}

export type DispatcherEvent =
  | { type: "recovered"; tasks: TaskRecord[]; message?: StoredMessage }
  | { type: "task_started"; task: TaskRecord }
  | { type: "task_finished"; task: TaskRecord; outcome: PipelineOutcome | void }
  | { type: "approval_needed"; approval: ApprovalPending };

interface Inflight {
  controller: AbortController;
  promise: Promise<void>;
}

// ---------------------------------------------------------------------------
// KanbanDispatcher
// ---------------------------------------------------------------------------

const STOP_SETTLE_TIMEOUT_MS = 10_000;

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
  private readonly maxInProgress: number;
  private readonly pollIntervalMs: number;
  private running = false;
  private stopping = false;
  private loopPromise: Promise<void> | null = null;
  private readonly inflight = new Map<string, Inflight>();
  private readonly emittedApprovals = new Set<string>();
  private wakeRequested = false;
  private wakeDeferred: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(deps: DispatcherDeps, options?: { maxInProgress?: number }) {
    this.deps = deps;
    this.maxInProgress = Math.max(1, options?.maxInProgress ?? deps.config.runtime.maxInProgress);
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    this.approvals = new ApprovalBroker(deps.db, deps.secrets, deps.now);
    this.approvals.onPendingChange = (list) => this.handlePendingChange(list);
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
        this.deps.secrets,
      );
      const message = appendMessage(this.deps.db, { taskId: null, role: "assistant", source: "system", content }, now);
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

  /** Delegates to the shared broker (first resolution wins). */
  resolveApproval(approvalId: string, allow: boolean, source?: string): { ok: boolean; reason?: "not_found" | "already_resolved" } {
    return this.approvals.resolve(approvalId, allow, source);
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
      if (!this.stopping) {
        try {
          failTask(this.deps.db, started.id, redactSecrets(errorMessage(err), this.deps.secrets), this.nowSec());
        } catch {
          // Terminal states reject failTask; the event below still fires.
        }
      }
      const fresh = getTask(this.deps.db, started.id) ?? started;
      this.emit({
        type: "task_finished",
        task: fresh,
        outcome: { kind: "failed", reason: errorMessage(err) },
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
