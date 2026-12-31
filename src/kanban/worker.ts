// Kanban worker pipelines (spec sections 5.3 and 5.6).
//
// runTaskPipeline drives one task through either:
// - "single-pass": one worker turn; the agent performs the git handoff itself
//   per the profile's workflow instructions, or
// - "gated": worker turn -> read-only judge loop (up to maxJudgeRounds) ->
//   deterministic finalizer (git push + optional finalizerCommand).
//
// Hard guarantees:
// - Every string that reaches the database or a notification passes through
//   redactSecrets(text, deps.secrets).
// - Permission requests register with the shared ApprovalBroker, freeze the
//   task timeout clock, and default to deny on timeout/abort.
// - Judge turns are read-only: every permission request is denied.
// - git push is deterministic daemon-side code (never the agent), never
//   --force, and never on a default-looking branch.
// - Expected failures never throw out of runTaskPipeline; unexpected
//   exceptions fail the task with a redacted message.

import type { Database } from "bun:sqlite";
import type * as acp from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildSafeAcpEnv } from "../acp/env";
import type { ApprovalScope, PermissionRuleSpec } from "../acp/permissions";
import type { SupervisorVerdict } from "../acp/supervisor";
import {
  isAuthRequiredError,
  isQuotaErrorValue,
  isQuotaTurnText,
  type AcpPermissionRequest,
  type AcpTurnEvent,
  type AcpTurnResult,
  type AgentRunner,
  type SendPromptOptions,
  type StartSessionOptions,
} from "../acp/runner";
import { defaultHomeDir, type AppConfig } from "../config";
import { loadProjectMemory, renderProjectFactsAppendix } from "../memory";
import { redactSecrets } from "../redact";
import { composeWorkerSystemPromptAppend, renderWorkerSkillsAppendix } from "../skills/render";
import { findProjectByPath, loadSkillCatalog } from "../skills/store";
import {
  appendMessage,
  attachTaskWorkspace,
  blockTask,
  completeTask,
  createApprovalRecord,
  GENERAL_PROJECT_SLUG,
  failTask,
  finishTaskAttempt,
  getApprovalRecord,
  getTask,
  insertTaskEvent,
  markWaitingApproval,
  recordTaskAttemptStart,
  resolveApprovalRecord,
  resumeTaskFromApproval,
  saveTaskDiffSnapshot,
  scheduleQuotaRetry,
  setTaskPrUrl,
  setTaskSessionId,
  startTask,
  type StoredMessage,
  type TaskRecord,
  type TaskWorkflow,
} from "./state";
import { createOrFindPullRequest, extractPrUrl } from "./pr";
import {
  ensureTaskWorktree,
  getCurrentWorktreeBranch,
  getDiffAndCommits,
  getTaskDiffSnapshot,
  isInsideDirectory,
  pushBranch as pushBranchDefault,
  runWorktreeSetup,
  type TaskWorktree,
} from "./worktree";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function defaultNowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Truncates to `max` characters without appending a marker. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

/** Keeps the tail of `text` (for stderr/stdout excerpts). */
function tail(text: string, max = 2000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

/**
 * Returns the trailing final summary from `text` up to `maxChars` characters,
 * snapping forward to a paragraph or line break near the start of the slice so
 * leading intermediate progress chatter never hides the final report.
 */
export function extractFinalSummaryExcerpt(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  let slice = trimmed.slice(trimmed.length - maxChars);
  const paraIdx = slice.indexOf("\n\n");
  if (paraIdx !== -1 && paraIdx < Math.floor(slice.length * 0.35)) {
    slice = slice.slice(paraIdx + 2).trimStart();
  } else {
    const lineIdx = slice.indexOf("\n");
    if (lineIdx !== -1 && lineIdx < Math.floor(slice.length * 0.2)) {
      slice = slice.slice(lineIdx + 1).trimStart();
    }
  }
  return `…\n${slice}`;
}

export interface DoneNoticeInput {
  taskId: string;
  projectSlug: string;
  title: string;
  isGeneralTask: boolean;
  branchName?: string | null;
  branchPushed?: boolean;
  prUrl?: string | null;
  workerText: string;
  commits: string[];
  secrets: string[];
  maxBodyChars?: number;
}

/**
 * Formats the chat/Telegram notification posted when a task finishes cleanly.
 * Keeps the `Task <id> done` prefix so TUI renders the green check icon and
 * both TUI/Web UI classify the message as a system notice.
 */
export function formatDoneNotice(opts: DoneNoticeInput): string {
  const parts: string[] = [];
  let header = `Task ${opts.taskId} done (${opts.projectSlug}): ${opts.title.trim()}`;
  if (!opts.isGeneralTask && opts.branchName) {
    header += ` · branch: ${opts.branchName}${opts.branchPushed ? " (pushed)" : ""}`;
  }
  if (opts.prUrl) {
    header += ` · PR: ${opts.prUrl}`;
  }
  parts.push(header);

  const safeSummary = extractFinalSummaryExcerpt(
    redactSecrets(opts.workerText, opts.secrets).trim(),
    opts.maxBodyChars ?? 1600,
  );
  if (safeSummary.length > 0) {
    parts.push(safeSummary);
  }

  if (!opts.isGeneralTask && opts.commits.length > 0) {
    const shown = opts.commits.slice(0, 5).map((c) => `• ${redactSecrets(c, opts.secrets)}`);
    if (opts.commits.length > 5) {
      shown.push(`• … (+${opts.commits.length - 5} more)`);
    }
    parts.push(`Commits:\n${shown.join("\n")}`);
  }

  return redactSecrets(parts.join("\n\n"), opts.secrets);
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function defaultWorkflowInstructions(workflow: TaskWorkflow): string {
  const lines = [
    "Work only inside the workspace directory you were assigned; do not touch other checkouts.",
    "Stay on the assigned branch already checked out in this worktree; do not create or switch to a different branch unless the task explicitly asks you to.",
    "Commit your work with English conventional commit messages (feat:, fix:, chore:, test:).",
    "Never use --no-verify and never force-push.",
    "Run the repository's quality gates (tests, typecheck, lint) before you finish.",
    "For bug fixes, trace the underlying root cause (not just the first symptom), check sibling call sites and platform/UI edge cases, and add targeted regression tests.",
    "Before finishing, inspect your full `git diff` line by line for stray edits, dead or redundant code, CLI help / README drift, and make sure every new command or option is tested.",
  ];
  if (workflow === "gated") {
    lines.push(
      "Do not push and do not open pull requests: the hub pushes the branch and runs the finalizer after the review pass passes.",
    );
  } else {
    lines.push(
      "Complete the git handoff yourself exactly as the profile's workflow instructions describe; still never use --no-verify or force-push.",
    );
  }
  lines.push(
    "Node >= 24 is already on PATH; do not manually export ~/.nvm to PATH.",
    'If you need a business or product decision, stop and ask by running: herald task block <task-id> --question "your question".',
  );
  lines.push("End your final message with a short summary of what you did.");
  return lines.join("\n");
}

/** Loads the project's workflow file content, or undefined when absent/unreadable. */
function loadWorkflowText(project: AppConfig["projects"][number]): string | undefined {
  const workflowFile = project.workflowFile;
  if (workflowFile === undefined || workflowFile.length === 0) return undefined;
  try {
    const content = readFileSync(workflowFile, "utf8").trim();
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

export function buildTaskPrompt(
  task: TaskRecord,
  project: AppConfig["projects"][number],
  workflow: TaskWorkflow,
  workflowText?: string,
): string {
  const instructions = workflowText !== undefined && workflowText.trim().length > 0
    ? workflowText
    : defaultWorkflowInstructions(workflow);
  const lines = [
    `You are implementing one Kanban task for the project "${project.slug}".`,
    "",
    `Task id: ${task.id}`,
    `Title: ${task.title}`,
  ];
  if (task.body.trim().length > 0) {
    lines.push("", "Body:", truncate(task.body.trim(), 8000));
  }
  lines.push("", "Workflow instructions:", instructions);
  return `${lines.join("\n")}\n`;
}

export interface JudgePromptInput {
  task: TaskRecord;
  diff: string;
  commits: string[];
  dirtyFiles: string[];
  repoChecks: Array<{ command: string; exitCode: number; output: string }>;
  workerText: string;
}

export function buildJudgePrompt(input: JudgePromptInput): string {
  const checks =
    input.repoChecks.length > 0
      ? input.repoChecks
          .map((check) => `- ${check.command} -> exit ${check.exitCode}\n${tail(check.output, 2000)}`)
          .join("\n")
      : "- (no deterministic repo checks were configured)";
  const commits = input.commits.length > 0 ? input.commits.join("\n") : "(no commits yet)";
  const diff = input.diff.trim().length > 0 ? truncate(input.diff, 60_000) : "(empty diff)";
  const dirty = input.dirtyFiles.length > 0 ? input.dirtyFiles.join("\n") : "(none)";
  const lines = [
    "You are a strict, READ-ONLY code reviewer. Do not modify any files; report findings only.",
    "Do NOT run shell commands (shell execution is disabled in judge sessions and will abort the turn). Review the diff and commits provided below (read-only file reads inside the workspace are permitted if needed), and ALWAYS end with the verdict line.",
    "",
    `Task id: ${input.task.id}`,
    `Title: ${input.task.title}`,
  ];
  if (input.task.body.trim().length > 0) {
    lines.push(`Body: ${truncate(input.task.body.trim(), 2000)}`);
  }
  lines.push(
    "",
    "Deterministic repo checks:",
    checks,
    "",
    "Commits under review:",
    commits,
    "",
    "Uncommitted (dirty) files:",
    dirty,
    "",
    "Diff of the changes:",
    diff,
    "",
    "Worker final report:",
    truncate(input.workerText, 4000),
    "",
    "Review the change set strictly for correctness, regressions, security issues, and missing quality gates:",
    "- Root cause: does the fix address the real root cause (not just one symptom), including edge cases and sibling call sites?",
    "- Tests: are all new commands, options, and bug fixes covered by focused regression tests?",
    "- Diff hygiene: no stray edits, dead/redundant code, broken CLI `--help` formatting, or unintended file changes.",
    "- User surface & docs: if CLI commands, flags, config keys, or user-visible behavior changed, are help text and README/CHANGELOG updated?",
    "- Security: no secret leaks, shell injection, or skipped quality gates.",
    "Answer with a verdict line exactly in one of these forms:",
    "Verdict: PASS",
    "Verdict: CHANGES_REQUESTED",
    "For CHANGES_REQUESTED, list the blocking issues after the verdict line.",
  );
  return `${lines.join("\n")}\n`;
}

function buildFollowUpPrompt(issues: string): string {
  return [
    "The review pass requested changes to your work.",
    "Blocking issues to fix:",
    issues,
    "",
    "Address every blocking issue in the same workspace, run the repository's quality gates again, and commit the fixes with English conventional commit messages. Do not push.",
    "End your final message with a short summary of what changed.",
  ].join("\n") + "\n";
}

export type JudgeVerdict = "PASS" | "CHANGES_REQUESTED";

/** Extracts `Verdict: PASS` / `Verdict: CHANGES_REQUESTED` from judge output. */
export function parseJudgeVerdict(text: string): { verdict: JudgeVerdict; issues: string } {
  const verdictPattern = /\bverdict\b\s*[*_:—-]*\s*(pass|changes_requested)/i;
  const match = verdictPattern.exec(text);
  if (match === null) {
    return { verdict: "CHANGES_REQUESTED", issues: "Judge returned no verdict" };
  }
  const verdict = match[1]!.toUpperCase() as JudgeVerdict;
  if (verdict === "PASS") return { verdict: "PASS", issues: "" };
  const issues = text
    .split(/\r?\n/)
    .filter((line) => !verdictPattern.test(line))
    .join("\n")
    .trim();
  return { verdict: "CHANGES_REQUESTED", issues: issues.length > 0 ? issues : text.trim() };
}

// ---------------------------------------------------------------------------
// Approval broker
// ---------------------------------------------------------------------------

export interface ApprovalPending {
  approvalId: string;
  /** Hub approvals have no Kanban task and are NULL here. */
  taskId: string | null;
  preview: string;
  title: string;
  kind: "tool" | "question";
  createdAt: number;
  reason?: string;
  suggestedRule?: PermissionRuleSpec | null;
}

export interface ApprovalRequestInput {
  taskId: string | null;
  acpSessionId?: string | null;
  toolCallId?: string | null;
  title: string;
  kind: "tool" | "question";
  /** Already-redacted preview; redacted again defensively. */
  preview: string;
  reason?: string;
  suggestedRule?: PermissionRuleSpec | null;
  /** Aborts when the agent cancels; a fired signal denies the request. */
  signal?: AbortSignal;
}

export interface ApprovalResolveResult {
  ok: boolean;
  reason?: "not_found" | "already_resolved";
  scope?: ApprovalScope;
  suggestedRule?: PermissionRuleSpec | null;
  taskId?: string | null;
}

export interface ApprovalDecisionWithScope {
  decision: "allow" | "deny";
  scope: ApprovalScope;
}

export interface ApprovalResolvedEvent {
  approvalId: string;
  /** Hub approvals have no Kanban task and are NULL here. */
  taskId: string | null;
  decision: "allow" | "deny";
  scope?: ApprovalScope;
  /** Who settled it: the responder source (`cli`, `telegram`, `ws`, …), `timeout`, `system` or `external`. */
  source: string;
}

/** How often a waiting approval re-reads its DB row (external `task cancel` detection). */
export const APPROVAL_ROW_POLL_MS = 1_000;

interface BrokerEntry {
  pending: ApprovalPending;
  resolved: boolean;
  decision: "allow" | "deny" | null;
  scope: ApprovalScope;
  waiters: Array<{
    resolve: (result: ApprovalDecisionWithScope) => void;
    timer: ReturnType<typeof setTimeout> | null;
    /** Polls the approvals row so an external `task cancel` releases the waiter. */
    poll: ReturnType<typeof setInterval> | null;
  }>;
}

/**
 * In-memory registry of pending approvals backed by the `approvals` table.
 * First resolution wins: resolve(), a wait timeout, and the agent's abort
 * signal all race through one guarded settle path.
 */
export class ApprovalBroker {
  private readonly entries = new Map<string, BrokerEntry>();
  private readonly db: Database;
  private secrets: string[];
  private readonly now: () => number;

  /** Optional listener invoked with the pending list after every change. */
  onPendingChange?: (list: ApprovalPending[]) => void;

  /**
   * Optional listener invoked once per approval when it settles, whatever the
   * path (human decision, wait timeout, agent abort, owner shutdown, or a row
   * settled outside this process). Exceptions thrown by it are swallowed.
   */
  onResolved?: (event: ApprovalResolvedEvent) => void;

  constructor(db: Database, secrets: string[] = [], now?: () => number) {
    this.db = db;
    this.secrets = [...secrets];
    this.now = now ?? defaultNowSec;
  }

  /** Updates the live secret values used to redact approval titles and previews. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets];
  }

  /** Persists a pending approval row and registers the in-memory entry. */
  register(input: ApprovalRequestInput): ApprovalPending {
    const preview = redactSecrets(input.preview, this.secrets);
    const title = redactSecrets(input.title, this.secrets);
    const record = createApprovalRecord(
      this.db,
      {
        taskId: input.taskId,
        acpSessionId: input.acpSessionId ?? null,
        toolCallId: input.toolCallId ?? null,
        preview,
      },
      this.now(),
    );
    const pending: ApprovalPending = {
      approvalId: record.id,
      taskId: input.taskId,
      preview,
      title,
      kind: input.kind,
      createdAt: record.createdAt,
      ...(input.reason !== undefined ? { reason: redactSecrets(input.reason, this.secrets) } : {}),
      ...(input.suggestedRule !== undefined ? { suggestedRule: input.suggestedRule } : {}),
    };
    const entry: BrokerEntry = { pending, resolved: false, decision: null, scope: "once", waiters: [] };
    this.entries.set(record.id, entry);

    const signal = input.signal;
    if (signal !== undefined) {
      if (signal.aborted) {
        this.abortEntry(record.id);
      } else {
        signal.addEventListener("abort", () => this.abortEntry(record.id), { once: true });
      }
    }
    this.emitChange();
    return pending;
  }

  /** Human resolution; the first call wins, later calls report already_resolved. */
  resolve(
    approvalId: string,
    allow: boolean,
    source: string = "cli",
    scope: ApprovalScope = "once",
  ): ApprovalResolveResult {
    const entry = this.entries.get(approvalId);
    if (entry === undefined) return { ok: false, reason: "not_found" };
    if (entry.resolved) return { ok: false, reason: "already_resolved" };
    const decision: "allow" | "deny" = allow ? "allow" : "deny";
    const effectiveScope: ApprovalScope = allow ? scope : "once";
    const status = allow ? "approved" : "denied";
    const record = resolveApprovalRecord(this.db, approvalId, status, source, this.now());
    entry.resolved = true;
    if (record === null) {
      // Row missing or already resolved elsewhere; still release the waiter.
      this.finishEntry(entry, decision, "external", "once");
      return { ok: false, reason: "already_resolved" };
    }
    this.finishEntry(entry, decision, source, effectiveScope);
    return {
      ok: true,
      scope: effectiveScope,
      suggestedRule: entry.pending.suggestedRule ?? null,
      taskId: entry.pending.taskId,
    };
  }

  /**
   * Waits for a decision along with its scope (`once` | `session` | `always`).
   * Timeout persists status 'timeout' and denies; abort also denies.
   */
  waitDecisionWithScope(
    approvalId: string,
    timeoutMs: number,
    onTimeout?: () => void,
  ): Promise<ApprovalDecisionWithScope> {
    const entry = this.entries.get(approvalId);
    if (entry === undefined) return Promise.resolve({ decision: "deny", scope: "once" });
    if (entry.resolved) {
      return Promise.resolve({ decision: entry.decision ?? "deny", scope: entry.scope });
    }
    return new Promise<ApprovalDecisionWithScope>((resolve) => {
      const waiter = {
        resolve,
        timer: null as ReturnType<typeof setTimeout> | null,
        poll: null as ReturnType<typeof setInterval> | null,
      };
      waiter.timer = setTimeout(() => {
        if (entry.resolved) return;
        resolveApprovalRecord(this.db, approvalId, "timeout", "timeout", this.now());
        entry.resolved = true;
        this.finishEntry(entry, "deny", "timeout", "once");
        onTimeout?.();
      }, timeoutMs);
      // The row can be settled outside this process (`herald task cancel`
      // from the terminal writes the DB directly): release the waiter as soon
      // as the row is no longer pending instead of waiting for the timeout.
      waiter.poll = setInterval(() => {
        if (entry.resolved) return;
        try {
          const record = getApprovalRecord(this.db, approvalId);
          if (record === null || record.status !== "pending") {
            entry.resolved = true;
            // The row was settled outside this process (e.g. `herald task
            // cancel`); report who the row says settled it when known.
            this.finishEntry(entry, "deny", record?.resolvedBy ?? "external", "once");
          }
        } catch {
          // Database closed under us (shutdown): release the waiter and drop
          // every timer so the timeout path never touches a closed DB either.
          entry.resolved = true;
          this.finishEntry(entry, "deny", "system", "once");
        }
      }, APPROVAL_ROW_POLL_MS);
      entry.waiters.push(waiter);
    });
  }

  /**
   * Waits for a decision. Timeout persists status 'timeout' (resolved_by
   * 'timeout') and denies; a fired abort signal also denies (persisted as
   * 'denied' by 'system').
   */
  waitDecision(approvalId: string, timeoutMs: number, onTimeout?: () => void): Promise<"allow" | "deny"> {
    return this.waitDecisionWithScope(approvalId, timeoutMs, onTimeout).then((r) => r.decision);
  }

  /** Returns in-memory metadata (`reason`, `suggestedRule`) for a pending approval. */
  getPendingMeta(
    approvalId: string,
  ): { reason?: string; suggestedRule?: PermissionRuleSpec | null; title?: string; kind?: "tool" | "question" } | null {
    const entry = this.entries.get(approvalId);
    if (entry === undefined || entry.resolved) return null;
    return {
      title: entry.pending.title,
      kind: entry.pending.kind,
      ...(entry.pending.reason !== undefined ? { reason: entry.pending.reason } : {}),
      ...(entry.pending.suggestedRule !== undefined ? { suggestedRule: entry.pending.suggestedRule } : {}),
    };
  }

  hasPending(): boolean {
    for (const entry of this.entries.values()) {
      if (!entry.resolved) return true;
    }
    return false;
  }

  listPending(): ApprovalPending[] {
    const list: ApprovalPending[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.resolved) list.push(entry.pending);
    }
    return list;
  }

  /** Denies and cancels every still-pending approval (owner shutdown); persisted as resolved_by 'system'. */
  cancelAll(): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.resolved) continue;
      this.db.run(
        "UPDATE approvals SET status = 'cancelled', resolved_by = 'system', resolved_at = ? WHERE id = ? AND status = 'pending'",
        [now, entry.pending.approvalId],
      );
      entry.resolved = true;
      this.finishEntry(entry, "deny", "system");
    }
    this.emitChange();
  }

  /** Abort (agent cancelled): deny the waiter, persist 'denied' by 'system'. */
  private abortEntry(approvalId: string): void {
    const entry = this.entries.get(approvalId);
    if (entry === undefined || entry.resolved) return;
    resolveApprovalRecord(this.db, approvalId, "denied", "system", this.now());
    entry.resolved = true;
    this.finishEntry(entry, "deny", "system");
  }

  /** Releases the waiters with `decision` and `scope`, then reports the settlement to `onResolved`. */
  private finishEntry(
    entry: BrokerEntry,
    decision: "allow" | "deny",
    source: string,
    scope: ApprovalScope = "once",
  ): void {
    entry.decision = decision;
    entry.scope = scope;
    const waiters = entry.waiters.splice(0);
    entry.waiters = [];
    for (const waiter of waiters) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      if (waiter.poll !== null) clearInterval(waiter.poll);
      waiter.resolve({ decision, scope });
    }
    this.emitChange();
    const listener = this.onResolved;
    if (listener === undefined) return;
    try {
      listener({
        approvalId: entry.pending.approvalId,
        taskId: entry.pending.taskId,
        decision,
        scope,
        source,
      });
    } catch {
      // A broken listener must never break the approval flow.
    }
  }

  private emitChange(): void {
    const listener = this.onPendingChange;
    if (listener === undefined) return;
    try {
      listener(this.listPending());
    } catch {
      // A broken listener must never break the approval flow.
    }
  }
}

// ---------------------------------------------------------------------------
// Task timeout controller (freeze while awaiting a human decision)
// ---------------------------------------------------------------------------

class TaskTimeoutController {
  private remainingMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private armedAt: number | null = null;
  private frozen = false;
  expired = false;

  constructor(totalMs: number, private readonly onExpire: () => void) {
    this.remainingMs = Math.max(1, totalMs);
  }

  arm(): void {
    if (this.expired) return;
    this.clearTimer();
    this.frozen = false;
    this.armedAt = Date.now();
    this.timer = setTimeout(() => {
      this.expired = true;
      this.onExpire();
    }, this.remainingMs);
  }

  /** Stops the clock while a permission request awaits a human. */
  freeze(): void {
    if (this.expired || this.armedAt === null || this.frozen) return;
    const elapsed = Date.now() - this.armedAt;
    this.remainingMs = Math.max(0, this.remainingMs - elapsed);
    this.clearTimer();
    this.frozen = true;
  }

  /** Continues with the remaining budget. */
  resume(): void {
    if (this.expired || !this.frozen) return;
    this.arm();
  }

  cancel(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.armedAt = null;
    this.frozen = false;
  }
}

// ---------------------------------------------------------------------------
// Pipeline types
// ---------------------------------------------------------------------------

export interface FinalizerContext {
  taskId: string;
  branchName: string;
  repoPath: string;
  worktreePath: string;
  summary: string;
  judgeVerdict: JudgeVerdict;
  judgeText: string;
}

/** Runs execution.finalizerCommand deterministically after judge PASS. */
export async function defaultRunFinalizer(
  command: string,
  ctx: FinalizerContext,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (signal?.aborted) {
    return { exitCode: -1, stdout: "", stderr: "finalizer aborted" };
  }
  const env: Record<string, string> = {
    ...buildSafeAcpEnv(),
    HERALD_TASK_ID: ctx.taskId,
    HERALD_BRANCH: ctx.branchName,
    HERALD_REPO_PATH: ctx.repoPath,
    HERALD_WORKTREE_PATH: ctx.worktreePath,
    HERALD_SUMMARY: ctx.summary,
    HERALD_JUDGE_VERDICT: ctx.judgeVerdict,
    HERALD_JUDGE_TEXT: ctx.judgeText,
  };
  return await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: ctx.worktreePath,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let settled = false;
    let sigkillSent = false;
    let escalateTimer: ReturnType<typeof setTimeout> | null = null;
    const pid = child.pid;
    const killGroup = (sig: NodeJS.Signals): void => {
      if (pid === undefined) return;
      if (sig === "SIGKILL") {
        if (sigkillSent) return;
        sigkillSent = true;
      }
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };
    const cleanup = (): void => {
      if (escalateTimer) {
        clearTimeout(escalateTimer);
        escalateTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (exitCode: number, stderrOverride?: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: stderrOverride ?? Buffer.concat(stderrChunks).toString("utf8"),
      });
    };
    const onAbort = (): void => {
      killGroup("SIGTERM");
      if (!escalateTimer) {
        escalateTimer = setTimeout(() => killGroup("SIGKILL"), 1500);
        escalateTimer.unref?.();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.once("error", (err: Error) => finish(-1, err.message));
    child.once("close", (code: number | null) => finish(code ?? -1));
  });
}

export type TaskActivityKind = "stage" | "tool_call" | "text_delta" | "judge_verdict";

export interface TaskActivityEvent {
  taskId: string;
  phase: "worktree" | "worker" | "judge" | "finalizer" | "done" | "failed" | "blocked" | "quota_retry";
  kind: TaskActivityKind;
  summary: string;
  toolCallId?: string;
  toolStatus?: string;
  timestamp: number;
}

const TOOL_ACTIVITY_MAX_CHARS = 120;
const TEXT_DELTA_ACTIVITY_MAX_CHARS = 140;
const TEXT_DELTA_THROTTLE_MS = 1500;

function singleLineExcerpt(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function safeEmitActivity(
  deps: WorkerDeps,
  opts: RunTaskOptions,
  event: TaskActivityEvent,
): void {
  const safeEvent: TaskActivityEvent = {
    ...event,
    summary: redactSecrets(event.summary, deps.secrets),
    ...(event.toolCallId !== undefined ? { toolCallId: redactSecrets(event.toolCallId, deps.secrets) } : {}),
    ...(event.toolStatus !== undefined ? { toolStatus: redactSecrets(event.toolStatus, deps.secrets) } : {}),
  };
  for (const listener of [deps.onActivity, opts.onActivity]) {
    if (listener === undefined) continue;
    try {
      listener(safeEvent);
    } catch {
      // A broken activity listener must never fail a task.
    }
  }
}

export interface WorkerDeps {
  db: Database;
  config: AppConfig;
  secrets: string[];
  runner: AgentRunner;
  judgeRunner?: AgentRunner;
  /** Resolved MCP servers attached to worker startSession/loadSession calls. */
  mcpServers?: acp.McpServer[];
  /** Resolved MCP servers attached to judge startSession calls. */
  judgeMcpServers?: acp.McpServer[];
  approvals: ApprovalBroker;
  project: AppConfig["projects"][number];
  /** Override workspace mode; `"none"` skips git worktree & setup (general tasks). */
  workspaceKind?: "worktree" | "dir" | "none";
  /** Ordered fallback worker models tried once each on quota errors before backoff. */
  fallbackModels?: string[];
  /**
   * The hub home whose skill tiers are loaded (spec §6.1); default
   * `defaultHomeDir()`. The profile and project tiers are read from here,
   * the repo tier from the task's worktree.
   */
  homeDir?: string;
  /** Broadcast hook; the worker persists the redacted chat message first and passes it here. */
  notify?: (
    text: string,
    taskId: string,
    message?: StoredMessage,
    options?: { excludeSource?: "cli" | "telegram" },
  ) => void;
  /** Optional live activity callback invoked on stage transitions, tool calls, text excerpts, and judge verdicts. */
  onActivity?: (event: TaskActivityEvent) => void;
  /** Optional persistence hook invoked when a user approves a suggested rule with scope `"always"`. */
  onPersistRule?: (rule: PermissionRuleSpec, projectSlug?: string) => void | Promise<void>;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Test overrides for config.runtime.*Sec. */
  timeouts?: { taskTimeoutMs?: number; approvalTimeoutMs?: number };
  /** Deterministic repo checks run before each judge round; default: none. */
  runRepoChecks?: (worktreePath: string) => Promise<Array<{ command: string; exitCode: number; output: string }>>;
  /** Injectable push (tests use a spy); default: real pushBranch. */
  pushBranch?: typeof pushBranchDefault;
  /** Injectable finalizer (tests use a spy); default: defaultRunFinalizer. */
  runFinalizer?: typeof defaultRunFinalizer;
  /** Injectable PR creator (tests use a spy); default: createOrFindPullRequest. */
  createPr?: typeof createOrFindPullRequest;
  /** Optional AI supervisor used in `auto` mode for grey-zone permission requests. */
  supervisor?: (
    task: TaskRecord,
    request: AcpPermissionRequest,
    signal: AbortSignal,
  ) => Promise<SupervisorVerdict>;
}

export interface RunTaskOptions {
  /** External stop (dispatcher.stop() or dispatcher.abortTask()); leaves the task in_progress (or cancelled if cancelTask ran). */
  signal?: AbortSignal;
  onStage?: (
    stage: "worktree" | "worker" | "judge" | "finalizer" | "done" | "failed" | "blocked" | "quota_retry",
    info?: Record<string, unknown>,
  ) => void;
  /** Optional live activity callback invoked on stage transitions, tool calls, text excerpts, and judge verdicts. */
  onActivity?: (event: TaskActivityEvent) => void;
}

// `judgeText` (Task 16) carries the FINAL judge text — the PASS text with its
// non-blocking notes, or the last CHANGES_REQUESTED text with the blocking
// issues — so the daemon can hand it to the reflector. It is redacted and is
// not persisted anywhere else; it is absent for tasks without a judge.
export type PipelineOutcome =
  | { kind: "done"; summary?: string; reason?: string; judgeText?: string }
  | { kind: "failed"; summary?: string; reason?: string; judgeText?: string }
  | { kind: "blocked"; summary?: string; reason?: string; judgeText?: string }
  | { kind: "quota_retry"; summary?: string; reason?: string }
  | { kind: "stopped"; summary?: string; reason?: string };

// ---------------------------------------------------------------------------
// runTaskPipeline
// ---------------------------------------------------------------------------

type TurnOutcome =
  | { type: "ok"; text: string }
  | { type: "agent_blocked" }
  | { type: "stopped"; reason: string }
  | { type: "quota" }
  | { type: "auth"; message: string }
  | { type: "timeout" }
  | { type: "failed"; message: string };

type TurnFailure = Exclude<TurnOutcome, { type: "ok"; text: string }>;

/** Picks "dir" vs "worktree" for the task's workspace (spec 5.3 step 1). */
function resolveWorkspaceKind(task: TaskRecord, repoPath: string): "worktree" | "dir" {
  const workspacePath = task.workspacePath;
  if (workspacePath === null || workspacePath.length === 0) return "worktree";
  try {
    if (!statSync(workspacePath).isDirectory()) return "worktree";
    const managedDir = join(repoPath, ".worktrees");
    return isInsideDirectory(managedDir, workspacePath) ? "worktree" : "dir";
  } catch {
    return "worktree";
  }
}

function buildSummary(secrets: string[], workerText: string, commits: string[]): string {
  const text = extractFinalSummaryExcerpt(redactSecrets(workerText, secrets).trim(), 4000);
  const commitLines = commits.length > 0 ? commits.join("\n") : "(no commits)";
  // Commit messages may quote secrets (e.g. pasted tokens); mask them too.
  return `${text}\nCommits:\n${redactSecrets(commitLines, secrets)}`;
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const maybeTail = (err as { stderrTail?: unknown } | null | undefined)?.stderrTail;
  const stderrTail = typeof maybeTail === "string" ? maybeTail : undefined;
  return stderrTail !== undefined && stderrTail.length > 0 ? `${message}\n${stderrTail}` : message;
}

/**
 * Runs one task through its pipeline. Never throws for expected failures;
 * unexpected exceptions fail the task with a redacted message (or report
 * "stopped" when an external stop is in flight).
 */
export async function runTaskPipeline(
  deps: WorkerDeps,
  taskInput: TaskRecord,
  opts: RunTaskOptions = {},
): Promise<PipelineOutcome> {
  try {
    return await runPipelineInner(deps, taskInput, opts);
  } catch (err) {
    if (opts.signal?.aborted) return { kind: "stopped", reason: "external stop" };
    try {
      if (getTask(deps.db, taskInput.id)?.status === "cancelled") {
        return { kind: "stopped", reason: "cancelled" };
      }
    } catch {
      // Closed database: continue to best-effort failure reporting.
    }
    const message = describeError(err);
    try {
      failTask(deps.db, taskInput.id, redactSecrets(message, deps.secrets), nowSecOf(deps));
    } catch {
      // Terminal states reject failTask; the outer outcome is what matters.
    }
    safeEmitActivity(deps, opts, {
      taskId: taskInput.id,
      phase: "failed",
      kind: "stage",
      summary: singleLineExcerpt(message, TOOL_ACTIVITY_MAX_CHARS) || "Task failed",
      timestamp: nowSecOf(deps),
    });
    const content = redactSecrets(`Task ${taskInput.id} failed: ${message}`, deps.secrets);
    let stored: StoredMessage | undefined;
    try {
      stored = appendMessage(
        deps.db,
        { taskId: taskInput.id, role: "assistant", source: "system", content },
        nowSecOf(deps),
      );
    } catch {
      // Closed database or missing task row must not crash the outer catch.
    }
    try {
      deps.notify?.(content, taskInput.id, stored);
    } catch {
      // Broken broadcast hooks must not break the pipeline.
    }
    // The ACP session is intentionally left for the idle reaper / startup
    // recovery: closing it here could break a later session/load resume.
    return { kind: "failed", reason: message };
  }
}

function nowSecOf(deps: WorkerDeps): number {
  return Math.floor((deps.now ?? defaultNowSec)());
}

async function closeSessionBestEffort(runner: AgentRunner, sessionId: string | null): Promise<void> {
  if (sessionId === null) return;
  try {
    await runner.closeSession(sessionId);
  } catch {
    // Best-effort close.
  }
}

/**
 * Renders the worker skills appendix once per pipeline run (spec §6.3): all
 * three tiers for the task's project — profile + project from the hub home,
 * repo tier from the task's worktree. Disabled skills or any failure yield
 * "" so the session appendix stays the workflow text alone.
 */
function renderTaskSkillsAppendix(deps: WorkerDeps, worktreePath: string): string {
  if (!deps.config.skills.enabled) return "";
  try {
    const catalog = loadSkillCatalog({
      homeDir: deps.homeDir ?? defaultHomeDir(),
      config: deps.config,
      project: deps.project,
      repoPath: worktreePath,
    });
    return renderWorkerSkillsAppendix(catalog, {
      cliBinPath: "herald",
      maxChars: deps.config.skills.maxIndexChars,
      skillsRepo: deps.project.skillsRepo,
    });
  } catch {
    return "";
  }
}

/**
 * The project facts appendix (memory-facts spec §3.2) for one task: the
 * comment-stripped text of `projects/<slug>/memory.md` in the hub home, read
 * when the session starts so a fact saved before the task reaches it without
 * a daemon restart. `<slug>` is the task's own project when its slug is
 * configured, else the project owning the session's path (`findProjectByPath`);
 * a task of no configured project, a project without a file, an unreadable or
 * comment-only file, and any failure yield "" — the session appendix then
 * stays what it is without project facts.
 */
function renderTaskProjectFactsAppendix(deps: WorkerDeps, task: TaskRecord, worktreePath: string): string {
  try {
    const project =
      deps.config.projects.find((candidate) => candidate.slug === task.projectSlug) ??
      findProjectByPath(deps.config, worktreePath);
    if (project === undefined) return "";
    const status = loadProjectMemory(deps.homeDir ?? defaultHomeDir(), project.slug, deps.config);
    return renderProjectFactsAppendix(status);
  } catch {
    return "";
  }
}

async function runPipelineInner(deps: WorkerDeps, taskInput: TaskRecord, opts: RunTaskOptions): Promise<PipelineOutcome> {
  const db = deps.db;
  const now = () => nowSecOf(deps);
  const redact = (text: string) => redactSecrets(text, deps.secrets);
  const emitActivity = (
    phase: TaskActivityEvent["phase"],
    kind: TaskActivityKind,
    summary: string,
    extra?: { toolCallId?: string; toolStatus?: string },
  ): void => {
    safeEmitActivity(deps, opts, {
      taskId: taskInput.id,
      phase,
      kind,
      summary,
      ...(extra?.toolCallId !== undefined ? { toolCallId: extra.toolCallId } : {}),
      ...(extra?.toolStatus !== undefined ? { toolStatus: extra.toolStatus } : {}),
      timestamp: now(),
    });
  };
  const makeTurnEventHandler = (phase: "worker" | "judge") => {
    let lastDeltaAtMs = 0;
    let pendingDelta = "";
    return (event: AcpTurnEvent): void => {
      if (event.type === "tool_call") {
        const tc = event.toolCall;
        const raw = tc.title ?? tc.name ?? tc.toolCallId;
        const summary = singleLineExcerpt(redact(raw), TOOL_ACTIVITY_MAX_CHARS);
        if (summary.length === 0) return;
        emitActivity(phase, "tool_call", summary, {
          ...(tc.toolCallId ? { toolCallId: tc.toolCallId } : {}),
          ...(typeof tc.status === "string" && tc.status.length > 0 ? { toolStatus: tc.status } : {}),
        });
        return;
      }
      if (event.type === "text_delta") {
        pendingDelta += event.text;
        const nowMs = Date.now();
        if (lastDeltaAtMs !== 0 && nowMs - lastDeltaAtMs < TEXT_DELTA_THROTTLE_MS) {
          return;
        }
        const excerpt = singleLineExcerpt(redact(pendingDelta), TEXT_DELTA_ACTIVITY_MAX_CHARS);
        pendingDelta = "";
        if (excerpt.length === 0) return;
        lastDeltaAtMs = nowMs;
        emitActivity(phase, "text_delta", excerpt);
      }
    };
  };
  const notify = (
    taskId: string,
    text: string,
    options?: { excludeSource?: "cli" | "telegram" },
  ): void => {
    const content = redact(text);
    const message = appendMessage(db, { taskId, role: "assistant", source: "system", content }, now());
    try {
      deps.notify?.(content, taskId, message, options);
    } catch {
      // Broken broadcast hooks must not break the pipeline.
    }
  };

  let task = getTask(db, taskInput.id) ?? taskInput;

  // Claim the task when the caller did not already start it (the dispatcher
  // normally does this atomically before invoking the pipeline).
  if (task.status === "ready") {
    task = startTask(db, task.id, undefined, now());
    opts.onStage?.("worktree");
  }

  // ------------------------------------------------------------------ timeout
  const taskTimeoutMs = deps.timeouts?.taskTimeoutMs ?? deps.config.runtime.taskTimeoutSec * 1000;
  const approvalTimeoutMs = deps.timeouts?.approvalTimeoutMs ?? deps.config.runtime.approvalTimeoutSec * 1000;

  const turnAbort = new AbortController();
  let sessionId: string | null = null;
  let timedOut = false;
  const timeoutController = new TaskTimeoutController(taskTimeoutMs, () => {
    timedOut = true;
    turnAbort.abort();
    if (sessionId !== null) {
      void deps.runner.cancel(sessionId).catch(() => {});
    }
  });
  timeoutController.arm();

  if (opts.signal !== undefined) {
    if (opts.signal.aborted) {
      turnAbort.abort();
      timeoutController.cancel();
    } else {
      opts.signal.addEventListener(
        "abort",
        () => {
          turnAbort.abort();
          timeoutController.cancel();
        },
        { once: true },
      );
    }
  }

  let workerSessionClosed = false;
  const closeWorkerSession = async (): Promise<void> => {
    if (workerSessionClosed || sessionId === null) return;
    workerSessionClosed = true;
    await closeSessionBestEffort(deps.runner, sessionId);
  };

  const isTaskCancelled = (): boolean => {
    try {
      return getTask(db, task.id)?.status === "cancelled";
    } catch {
      return false;
    }
  };

  try {
    // ------------------------------------------------------------- worktree
    if (opts.signal?.aborted || isTaskCancelled()) {
      return { kind: "stopped", reason: "cancelled" };
    }
    const isGeneralTask =
      deps.workspaceKind === "none" || task.projectSlug === GENERAL_PROJECT_SLUG;
    let wt: TaskWorktree;
    if (isGeneralTask) {
      const hubRoot = deps.homeDir ?? defaultHomeDir();
      wt = {
        worktreePath: hubRoot,
        branchName: "",
        baseCommit: "",
        repoPath: hubRoot,
        reused: true,
      };
    } else {
      emitActivity("worktree", "stage", "Preparing worktree");
      const repoPath = deps.project.paths[0]!;
      const kind = resolveWorkspaceKind(task, repoPath);
      wt = await ensureTaskWorktree({
        taskId: task.id,
        project: { slug: deps.project.slug, paths: deps.project.paths, defaultBranch: deps.project.defaultBranch },
        workspaceKind: kind,
        workspacePath: kind === "dir" ? task.workspacePath : null,
        branchName: task.branchName,
      });
      if (deps.project.worktreeSetup !== undefined) {
        emitActivity("worktree", "stage", "Running worktree setup…");
        await runWorktreeSetup({
          repoPath: wt.repoPath,
          worktreePath: wt.worktreePath,
          setup: deps.project.worktreeSetup,
          env: buildSafeAcpEnv(),
          secrets: deps.secrets,
          signal: turnAbort.signal,
          reused: wt.reused,
        });
      }
    }
    deps.runner.setWorkspaceRoot?.(wt.worktreePath);
    deps.judgeRunner?.setWorkspaceRoot?.(wt.worktreePath);
    if (!isGeneralTask) {
      const current = getTask(db, task.id) ?? task;
      if (
        current.workspacePath !== wt.worktreePath ||
        current.branchName !== wt.branchName ||
        current.baseCommit !== wt.baseCommit
      ) {
        attachTaskWorkspace(
          db,
          task.id,
          { workspacePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit },
          now(),
        );
      }
    }

    // -------------------------------------------------------------- session
    if (opts.signal?.aborted || isTaskCancelled()) {
      return { kind: "stopped", reason: "cancelled" };
    }
    const workflowText = loadWorkflowText(deps.project) ?? defaultWorkflowInstructions(task.workflow);
    const projectFactsAppendix = renderTaskProjectFactsAppendix(deps, task, wt.worktreePath);
    const skillsAppendix = renderTaskSkillsAppendix(deps, wt.worktreePath);
    const systemPromptAppend = composeWorkerSystemPromptAppend(workflowText, projectFactsAppendix, skillsAppendix);
    const workerMcp = deps.mcpServers !== undefined ? { mcpServers: deps.mcpServers } : {};
    sessionId = task.acpSessionId !== null
      ? (await deps.runner.loadSession(task.acpSessionId, wt.worktreePath, { systemPromptAppend, ...workerMcp })).sessionId
      : (await deps.runner.startSession({ cwd: wt.worktreePath, systemPromptAppend, ...workerMcp })).sessionId;
    setTaskSessionId(db, task.id, sessionId, now());

    // --------------------------------------------------- permission handler
    const handlePermissionRequest = async (request: AcpPermissionRequest): Promise<"allow" | "deny"> => {
      if (request.signal.aborted) return "deny";
      let safeReason = redact(request.reason);

      if (request.supervisorEligible === true && deps.supervisor !== undefined) {
        const supervisorAbort = new AbortController();
        const abortSupervisor = (): void => supervisorAbort.abort();
        if (turnAbort.signal.aborted || request.signal.aborted) {
          supervisorAbort.abort();
        } else {
          turnAbort.signal.addEventListener("abort", abortSupervisor, { once: true });
          request.signal.addEventListener("abort", abortSupervisor, { once: true });
        }
        timeoutController.freeze();
        let verdict: SupervisorVerdict;
        try {
          verdict = await deps.supervisor(task, request, supervisorAbort.signal);
        } catch (err) {
          verdict = {
            decision: "escalate",
            reason: `Supervisor error (${describeError(err)})`,
          };
        } finally {
          turnAbort.signal.removeEventListener("abort", abortSupervisor);
          request.signal.removeEventListener("abort", abortSupervisor);
          timeoutController.resume();
        }
        const safeVerdictReason = redact(verdict.reason);
        const safeTitle = redact(request.title);
        try {
          insertTaskEvent(
            db,
            task.id,
            `supervisor_${verdict.decision}`,
            {
              toolCallId: request.toolCallId,
              title: safeTitle,
              decision: verdict.decision,
              reason: safeVerdictReason,
            },
            now(),
          );
        } catch {
          // Audit event failure must not break permission handling.
        }
        if (verdict.decision === "allow") {
          emitActivity("worker", "stage", `✓ auto-approved by hub: ${safeTitle} (${safeVerdictReason})`);
          return "allow";
        }
        if (verdict.decision === "deny") {
          emitActivity("worker", "stage", `✕ denied by hub: ${safeTitle} (${safeVerdictReason})`);
          return "deny";
        }
        emitActivity("worker", "stage", `⚠ escalated to human: ${safeTitle} (${safeVerdictReason})`);
        safeReason = `Escalated by hub (${safeVerdictReason})${safeReason ? ` · ${safeReason}` : ""}`;
      }

      const pending = deps.approvals.register({
        taskId: task.id,
        acpSessionId: sessionId,
        toolCallId: request.toolCallId,
        title: redact(request.title),
        kind: request.kind,
        preview: request.preview,
        reason: safeReason,
        suggestedRule: request.suggestedRule ?? null,
        signal: request.signal,
      });
      // A second concurrent permission request may arrive while the task is
      // already waiting_approval; that is not an error, just do not transition twice.
      try {
        markWaitingApproval(db, task.id, now());
      } catch {
        // Already waiting_approval (or no longer active); the decision still flows.
      }
      const compactTitle = pending.title.replace(/\s+/g, " ").trim();
      const shortTitle = compactTitle.length > 140 ? `${compactTitle.slice(0, 140)}…` : compactTitle;
      notify(
        task.id,
        `Approval needed for ${shortTitle} (approve: herald task approve ${pending.approvalId} / deny: herald task deny ${pending.approvalId})`,
        { excludeSource: "telegram" },
      );
      timeoutController.freeze();
      try {
        const { decision, scope } = await deps.approvals.waitDecisionWithScope(
          pending.approvalId,
          approvalTimeoutMs,
        );
        if (decision === "allow" && (scope === "session" || scope === "always") && pending.suggestedRule) {
          deps.runner.addSessionRule?.(pending.suggestedRule);
          if (scope === "always") {
            try {
              await deps.onPersistRule?.(pending.suggestedRule, deps.project.slug);
            } catch {
              // Persistence failure must not break the already-approved decision.
            }
          }
        }
        // `herald task cancel` settles the row out-of-process: the waiter is
        // released as "deny"; do not resume a task that is no longer waiting.
        if (getTask(db, task.id)?.status === "waiting_approval") {
          resumeTaskFromApproval(db, task.id, decision, now());
        }
        return decision;
      } finally {
        timeoutController.resume();
      }
    };

    const workerSendOpts = (): SendPromptOptions => ({
      signal: turnAbort.signal,
      onPermissionRequest: handlePermissionRequest,
      permissionTimeoutMs: 86_400_000, // the worker manages the approval timeout itself
      onEvent: makeTurnEventHandler("worker"),
    });

    // --------------------------------------------------------- turn helpers
    const mapTurnError = (err: unknown): TurnFailure => {
      if (isTaskCancelled()) return { type: "stopped", reason: "cancelled" };
      if (opts.signal?.aborted) return { type: "stopped", reason: "external stop" };
      if (timedOut) return { type: "timeout" };
      if (isQuotaErrorValue(err)) return { type: "quota" };
      if (isAuthRequiredError(err)) return { type: "auth", message: describeError(err) };
      return { type: "failed", message: describeError(err) };
    };

    const triedFallbacks = new Set<string>();
    const activeWorkerModel =
      task.complexity === "complex"
        ? (deps.config.models.complexWorker || deps.config.models.worker || "")
        : (deps.config.models.worker || "");
    if (activeWorkerModel.length > 0) triedFallbacks.add(activeWorkerModel);

    let workerAttemptNum = 0;
    const runWorkerTurn = async (prompt: string): Promise<TurnOutcome> => {
      workerAttemptNum++;
      const attemptStartMs = Date.now();
      let attemptId: number | null = null;
      try {
        attemptId = recordTaskAttemptStart(db, {
          taskId: task.id,
          kind: "worker",
          attempt: workerAttemptNum,
          model: activeWorkerModel || null,
          startedAt: now(),
        });
      } catch {
        // Attempt telemetry must never block execution.
      }
      const closeAttempt = (verdict: string, summary?: string): void => {
        if (attemptId === null) return;
        try {
          finishTaskAttempt(db, attemptId, {
            finishedAt: now(),
            durationMs: Math.max(0, Date.now() - attemptStartMs),
            verdict,
            summary: summary ? redact(summary).slice(0, 500) : null,
          });
        } catch {
          // Ignore telemetry write error.
        }
        attemptId = null;
      };

      while (true) {
        let result: AcpTurnResult;
        try {
          result = await deps.runner.sendPrompt(sessionId!, prompt, workerSendOpts());
        } catch (err) {
          const mapped = mapTurnError(err);
          if (mapped.type === "quota") {
            const nextModel = (deps.fallbackModels ?? []).find(
              (m) => m.length > 0 && !triedFallbacks.has(m),
            );
            if (nextModel !== undefined && typeof deps.runner.setModel === "function" && sessionId !== null) {
              triedFallbacks.add(nextModel);
              try {
                await deps.runner.setModel(sessionId, nextModel);
                emitActivity("worker", "stage", `Quota hit; switching worker to fallback model ${nextModel}`);
                continue;
              } catch {
                // Fallback model failed to apply; try next or schedule quota retry.
              }
            }
          }
          closeAttempt(mapped.type, mapped.type === "failed" || mapped.type === "auth" ? mapped.message : mapped.type);
          return mapped;
        }
        const fresh = getTask(db, task.id);
        if (fresh?.status === "cancelled") {
          closeAttempt("cancelled");
          return { type: "stopped", reason: "cancelled" };
        }
        if (fresh?.status === "blocked") {
          closeAttempt("blocked");
          return { type: "agent_blocked" };
        }
        if (opts.signal?.aborted) {
          closeAttempt("stopped", "external stop");
          return { type: "stopped", reason: "external stop" };
        }
        if (timedOut) {
          closeAttempt("timeout");
          return { type: "timeout" };
        }
        if (isQuotaTurnText(result.text)) {
          const nextModel = (deps.fallbackModels ?? []).find(
            (m) => m.length > 0 && !triedFallbacks.has(m),
          );
          if (nextModel !== undefined && typeof deps.runner.setModel === "function" && sessionId !== null) {
            triedFallbacks.add(nextModel);
            try {
              await deps.runner.setModel(sessionId, nextModel);
              emitActivity("worker", "stage", `Quota hit; switching worker to fallback model ${nextModel}`);
              continue;
            } catch {
              // Fallback model failed to apply; fall through to quota retry.
            }
          }
          closeAttempt("quota");
          return { type: "quota" };
        }
        if (result.cancelled) {
          closeAttempt("cancelled");
          return { type: "failed", message: "Worker turn was cancelled" };
        }
        closeAttempt("ok", singleLineExcerpt(result.text, 240));
        return { type: "ok", text: result.text };
      }
    };

    /** Performs the state transitions for a failed/stopped turn outcome. */
    const handleTurnFailure = async (outcome: TurnFailure): Promise<PipelineOutcome> => {
      switch (outcome.type) {
        case "agent_blocked": {
          // Blocked tasks keep their ACP session for later resume.
          emitActivity("blocked", "stage", "Blocked awaiting input");
          return { kind: "stopped", reason: "blocked" };
        }
        case "stopped": {
          if (sessionId !== null) {
            try {
              await deps.runner.cancel(sessionId);
            } catch {
              // Best-effort cancel.
            }
          }
          return { kind: "stopped", reason: outcome.reason };
        }
        case "quota": {
          scheduleQuotaRetry(db, task.id, deps.config.runtime.quotaBackoffSec, now());
          notify(task.id, "Quota exhausted; retry scheduled");
          opts.onStage?.("quota_retry");
          emitActivity("quota_retry", "stage", "Quota exhausted; retry scheduled");
          await closeWorkerSession();
          return { kind: "quota_retry" };
        }
        case "auth": {
          blockTask(
            db,
            task.id,
            redact(
              `Antigravity authentication required: run \`agy login\` and unblock this task. ${outcome.message}`,
            ),
            sessionId,
            now(),
          );
          opts.onStage?.("blocked", { reason: "auth_required" });
          emitActivity("blocked", "stage", "Authentication required");
          return { kind: "blocked", reason: "auth_required" };
        }
        case "timeout": {
          const timeoutSec = Math.max(1, Math.round(taskTimeoutMs / 1000));
          failTask(db, task.id, redact(`Task timed out after ${timeoutSec} s`), now());
          notify(task.id, `Task ${task.id} timed out after ${timeoutSec} s`);
          opts.onStage?.("failed", { reason: "timeout" });
          emitActivity("failed", "stage", `Timed out after ${timeoutSec} s`);
          await closeWorkerSession();
          return { kind: "failed", reason: "timeout" };
        }
        case "failed": {
          if (isTaskCancelled()) return { kind: "stopped", reason: "cancelled" };
          failTask(db, task.id, redact(outcome.message), now());
          notify(task.id, `Task ${task.id} failed: ${outcome.message}`);
          opts.onStage?.("failed");
          emitActivity("failed", "stage", singleLineExcerpt(outcome.message, TOOL_ACTIVITY_MAX_CHARS) || "Task failed");
          await closeWorkerSession();
          return { kind: "failed", reason: outcome.message };
        }
      }
    };

    const syncActiveWorktreeBranch = async (): Promise<void> => {
      if (isGeneralTask) return;
      try {
        const active = await getCurrentWorktreeBranch(wt.worktreePath);
        if (
          active !== null &&
          active.length > 0 &&
          active !== wt.branchName &&
          active !== deps.project.defaultBranch &&
          active !== "main" &&
          active !== "master" &&
          !active.startsWith("origin/")
        ) {
          wt.branchName = active;
          try {
            db.run("UPDATE tasks SET branch_name = ? WHERE id = ?", [active, task.id]);
          } catch {
            // Best-effort DB sync; never fail completion over branch metadata.
          }
        }
      } catch {
        // Best-effort branch detection.
      }
    };

    const completeAsDone = async (
      workerText: string,
      extra: string,
      judgeText?: string,
      extraOpts?: { prUrl?: string | null; branchPushed?: boolean },
    ): Promise<PipelineOutcome> => {
      // `herald task cancel` while this worker was running: the user's
      // transition wins — never resurrect the task as done. A cancel followed
      // by `task retry` re-claims the task with a new started_at, so an old
      // run must not complete the new one either.
      const current = getTask(db, task.id);
      if (current === null || current.status === "cancelled" || current.startedAt !== task.startedAt) {
        await closeWorkerSession();
        return { kind: "stopped", reason: "task cancelled or re-claimed while running" };
      }
      await syncActiveWorktreeBranch();
      const commits = isGeneralTask
        ? []
        : (await getDiffAndCommits(wt.worktreePath, wt.baseCommit, {
            preferredBaseRef: `origin/${deps.project.defaultBranch}`,
          })).commits;
      // Save a redacted diff snapshot so the Web UI remains readable after worktree GC.
      if (!isGeneralTask) {
        try {
          const snap = await getTaskDiffSnapshot(
            wt.worktreePath,
            deps.project.defaultBranch,
            120_000,
            deps.secrets,
          );
          if (snap.available) {
            saveTaskDiffSnapshot(db, task.id, { diff: snap.diff, commits: snap.commits }, now());
          }
        } catch {
          // Best-effort snapshot.
        }
      }

      // The FINAL summary (worker text + commits + extra, e.g. finalizer
      // stdout) must be masked before it reaches tasks.result_summary,
      // task_events.payload_json, or notify().
      const summary = redact(`${buildSummary(deps.secrets, workerText, commits)}${extra}`);

      // PR URL extraction or optional post-step creation.
      let prUrl: string | null =
        extraOpts?.prUrl ?? extractPrUrl(extra) ?? extractPrUrl(workerText) ?? current.prUrl;
      const shouldCreatePr =
        prUrl === null &&
        !isGeneralTask &&
        (deps.project.prCommand !== undefined && deps.project.prCommand.trim().length > 0
          ? true
          : extraOpts?.branchPushed === true && (deps.project.prMode ?? "none") !== "none");
      if (shouldCreatePr) {
        const createPrFn = deps.createPr ?? createOrFindPullRequest;
        const prRes = await createPrFn({
          project: deps.project,
          task,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          summary,
          env: buildSafeAcpEnv(),
          secrets: deps.secrets,
          signal: turnAbort.signal,
        });
        if (prRes.url) {
          prUrl = prRes.url;
        } else if (prRes.warning) {
          emitActivity("finalizer", "stage", redact(prRes.warning));
        }
      }
      if (prUrl !== null) {
        try {
          setTaskPrUrl(db, task.id, prUrl, now());
        } catch {
          prUrl = null;
        }
      }

      completeTask(db, task.id, summary, now());
      notify(
        task.id,
        formatDoneNotice({
          taskId: task.id,
          projectSlug: deps.project.slug,
          title: task.title,
          isGeneralTask,
          branchName: wt.branchName,
          branchPushed: extraOpts?.branchPushed,
          prUrl,
          workerText,
          commits,
          secrets: deps.secrets,
        }),
      );
      opts.onStage?.("done");
      emitActivity("done", "stage", prUrl ? `Task done · PR: ${prUrl}` : "Task done");
      await closeWorkerSession();
      // The judge text on the outcome is masked too (it reaches the reflector
      // prompt and the daemon log); the key stays absent without a judge.
      const maskedJudgeText = judgeText === undefined ? undefined : redact(judgeText);
      return maskedJudgeText === undefined
        ? { kind: "done", summary }
        : { kind: "done", summary, judgeText: maskedJudgeText };
    };

    // ------------------------------------------------------------- pipeline
    if (isGeneralTask || task.workflow === "single-pass") {
      opts.onStage?.("worker");
      emitActivity("worker", "stage", isGeneralTask ? "Running general task" : "Running worker (single-pass)");
      const turn = await runWorkerTurn(buildTaskPrompt(task, deps.project, "single-pass", workflowText));
      if (turn.type !== "ok") return await handleTurnFailure(turn);
      return await completeAsDone(turn.text, "");
    }

    // Gated: worker -> judge loop -> deterministic finalizer.
    const judgeRunner = deps.judgeRunner ?? deps.runner;
    const maxJudgeRounds = Math.max(1, deps.config.execution.maxJudgeRounds);
    const finalizerCommand = deps.config.execution.finalizerCommand;

    opts.onStage?.("worker");
    emitActivity("worker", "stage", "Running worker");
    let workerText: string;
    {
      const turn = await runWorkerTurn(buildTaskPrompt(task, deps.project, "gated", workflowText));
      if (turn.type !== "ok") return await handleTurnFailure(turn);
      workerText = turn.text;
    }

    let judgeTextFinal = "";
    for (let round = 1; round <= maxJudgeRounds; round++) {
      if (opts.signal?.aborted || isTaskCancelled()) {
        return { kind: "stopped", reason: "cancelled" };
      }
      opts.onStage?.("judge", { round });
      emitActivity("judge", "stage", `Running judge (round ${round}/${maxJudgeRounds})`);
      const repoChecks = deps.runRepoChecks
        ? await deps.runRepoChecks(wt.worktreePath)
        : [];
      const preferredBaseRef = `origin/${deps.project.defaultBranch}`;
      const { diff, commits, dirtyFiles } = await getDiffAndCommits(wt.worktreePath, wt.baseCommit, { preferredBaseRef });
      const judgePrompt = buildJudgePrompt({ task, diff, commits, dirtyFiles, repoChecks, workerText });

      const runJudgeOnce = async (
        promptText: string,
      ): Promise<{ ok: true; text: string } | { ok: false; outcome: PipelineOutcome }> => {
        let session: string | null = null;
        try {
          // The judge checks the diff against the project's conventions, so it
          // gets the same project facts as the worker (memory-facts spec §3.2).
          // Without facts or MCP servers the options object stays `{ cwd }` as before.
          const judgeSessionOpts: StartSessionOptions = {
            cwd: wt.worktreePath,
            ...(projectFactsAppendix === "" ? {} : { systemPromptAppend: projectFactsAppendix }),
            ...(deps.judgeMcpServers !== undefined ? { mcpServers: deps.judgeMcpServers } : {}),
          };
          session = (await judgeRunner.startSession(judgeSessionOpts)).sessionId;
          let judgeResult: AcpTurnResult;
          try {
            judgeResult = await judgeRunner.sendPrompt(session, promptText, {
              signal: turnAbort.signal,
              onPermissionRequest: () => "deny", // judge turns are strictly read-only
              permissionTimeoutMs: 86_400_000,
              onEvent: makeTurnEventHandler("judge"),
            });
          } finally {
            await closeSessionBestEffort(judgeRunner, session);
          }
          // Same post-turn mapping as runWorkerTurn: a judge reporting quota
          // exhaustion as plain turn-completion text, an external stop, or a
          // timeout must not be mistaken for a missing verdict
          // (CHANGES_REQUESTED) and burn a judge round.
          if (isTaskCancelled()) return { ok: false, outcome: await handleTurnFailure({ type: "stopped", reason: "cancelled" }) };
          if (timedOut) return { ok: false, outcome: await handleTurnFailure({ type: "timeout" }) };
          if (opts.signal?.aborted || judgeResult.cancelled) {
            return { ok: false, outcome: await handleTurnFailure({ type: "stopped", reason: "external stop" }) };
          }
          if (isQuotaTurnText(judgeResult.text)) return { ok: false, outcome: await handleTurnFailure({ type: "quota" }) };
          return { ok: true, text: judgeResult.text };
        } catch (err) {
          return { ok: false, outcome: await handleTurnFailure(mapTurnError(err)) };
        }
      };

      const judgeStartMs = Date.now();
      let judgeAttemptId: number | null = null;
      try {
        judgeAttemptId = recordTaskAttemptStart(db, {
          taskId: task.id,
          kind: "judge",
          attempt: round,
          model: deps.config.models.judge || null,
          startedAt: now(),
        });
      } catch {
        // Ignore telemetry error.
      }
      const closeJudgeAttempt = (verdict: string, summary?: string): void => {
        if (judgeAttemptId === null) return;
        try {
          finishTaskAttempt(db, judgeAttemptId, {
            finishedAt: now(),
            durationMs: Math.max(0, Date.now() - judgeStartMs),
            verdict,
            summary: summary ? redact(summary).slice(0, 500) : null,
          });
        } catch {
          // Ignore telemetry error.
        }
        judgeAttemptId = null;
      };

      const firstJudge = await runJudgeOnce(judgePrompt);
      if (!firstJudge.ok) {
        closeJudgeAttempt(firstJudge.outcome.kind, firstJudge.outcome.reason);
        return firstJudge.outcome;
      }
      let judgeText = firstJudge.text;
      if (judgeText.trim().length === 0) {
        emitActivity("judge", "stage", "Judge returned empty output; retrying without tools");
        const retryPrompt = `${judgePrompt}\nIMPORTANT: Your previous review turn ended without output because a tool call was denied. Do NOT invoke any tools at all. Review strictly from the diff above and reply with Verdict: PASS or Verdict: CHANGES_REQUESTED.\n`;
        const retryJudge = await runJudgeOnce(retryPrompt);
        if (!retryJudge.ok) {
          closeJudgeAttempt(retryJudge.outcome.kind, retryJudge.outcome.reason);
          return retryJudge.outcome;
        }
        judgeText = retryJudge.text;
      }

      const { verdict, issues } = parseJudgeVerdict(judgeText);
      const firstIssueLine = singleLineExcerpt(issues.split(/\r?\n/)[0] ?? "", TOOL_ACTIVITY_MAX_CHARS);
      closeJudgeAttempt(verdict, verdict === "PASS" ? "PASS" : firstIssueLine || "CHANGES_REQUESTED");
      if (verdict === "PASS") {
        emitActivity("judge", "judge_verdict", "Verdict: PASS");
        judgeTextFinal = judgeText;
        break;
      }
      emitActivity(
        "judge",
        "judge_verdict",
        firstIssueLine.length > 0 ? `Verdict: CHANGES_REQUESTED — ${firstIssueLine}` : "Verdict: CHANGES_REQUESTED",
      );
      if (round < maxJudgeRounds) {
        opts.onStage?.("worker", { round: round + 1, reason: "judge_changes_requested" });
        emitActivity("worker", "stage", `Addressing judge feedback (round ${round + 1})`);
        const turn = await runWorkerTurn(buildFollowUpPrompt(issues));
        if (turn.type !== "ok") return await handleTurnFailure(turn);
        workerText = turn.text;
        continue;
      }
      // Exhausted all judge rounds without a pass.
      blockTask(
        db,
        task.id,
        redact(
          `⏸ Task ${task.id} (${deps.project.slug}) blocked — ${task.title}: Judge did not pass after ${maxJudgeRounds} round(s). Blocking issues:\n${issues}`,
        ),
        sessionId,
        now(),
      );
      opts.onStage?.("blocked", { reason: "judge_did_not_pass", rounds: maxJudgeRounds });
      emitActivity("blocked", "stage", `Judge did not pass after ${maxJudgeRounds} round(s)`);
      return { kind: "blocked", reason: "judge_did_not_pass", judgeText: redact(judgeText) };
    }

    if (judgeTextFinal === "" ) {
      // Unreachable, but keeps TypeScript honest about the loop's exit paths.
      return { kind: "blocked", reason: "judge_did_not_pass" };
    }

    // ------------------------------------------------------ stage 3: push +
    // finalizer
    if (opts.signal?.aborted || isTaskCancelled()) {
      await closeWorkerSession();
      return { kind: "stopped", reason: "cancelled" };
    }
    opts.onStage?.("finalizer");
    emitActivity("finalizer", "stage", "Running finalizer");
    await syncActiveWorktreeBranch();
    const pushBranchFn = deps.pushBranch ?? pushBranchDefault;
    try {
      await pushBranchFn(wt.worktreePath, wt.branchName);
    } catch (err) {
      if (opts.signal?.aborted || isTaskCancelled()) {
        await closeWorkerSession();
        return { kind: "stopped", reason: "cancelled" };
      }
      const message = describeError(err);
      failTask(db, task.id, redact(message), now());
      notify(task.id, `Task ${task.id} failed: ${message}`);
      opts.onStage?.("failed", { reason: "push_failed" });
      emitActivity("failed", "stage", `Push failed: ${singleLineExcerpt(message, 90)}`);
      await closeWorkerSession();
      return { kind: "failed", reason: "push_failed" };
    }

    const { commits } = await getDiffAndCommits(wt.worktreePath, wt.baseCommit);
    const summary = buildSummary(deps.secrets, workerText, commits);

    if (finalizerCommand.trim().length > 0) {
      if (opts.signal?.aborted || isTaskCancelled()) {
        await closeWorkerSession();
        return { kind: "stopped", reason: "cancelled" };
      }
      const runFinalizerFn = deps.runFinalizer ?? defaultRunFinalizer;
      const finStartMs = Date.now();
      let finAttemptId: number | null = null;
      try {
        finAttemptId = recordTaskAttemptStart(db, {
          taskId: task.id,
          kind: "finalizer",
          attempt: 1,
          model: null,
          startedAt: now(),
        });
      } catch {
        // Ignore telemetry error.
      }
      const finalized = await runFinalizerFn(
        finalizerCommand,
        {
          taskId: task.id,
          branchName: wt.branchName,
          repoPath: deps.project.paths[0] ?? wt.worktreePath,
          worktreePath: wt.worktreePath,
          summary,
          judgeVerdict: "PASS",
          judgeText: judgeTextFinal,
        },
        turnAbort.signal,
      );
      if (finAttemptId !== null) {
        try {
          finishTaskAttempt(db, finAttemptId, {
            finishedAt: now(),
            durationMs: Math.max(0, Date.now() - finStartMs),
            verdict: finalized.exitCode === 0 ? "ok" : `exit_${finalized.exitCode}`,
            summary: redact(finalized.exitCode === 0 ? finalized.stdout : finalized.stderr).slice(0, 500),
          });
        } catch {
          // Ignore telemetry error.
        }
      }
      if (opts.signal?.aborted || isTaskCancelled()) {
        await closeWorkerSession();
        return { kind: "stopped", reason: "cancelled" };
      }
      if (finalized.exitCode !== 0) {
        blockTask(
          db,
          task.id,
          redact(`Finalizer command failed (exit ${finalized.exitCode}): ${tail(finalized.stderr, 2000)}`),
          sessionId,
          now(),
        );
        opts.onStage?.("blocked", { reason: "finalizer_failed" });
        emitActivity("blocked", "stage", `Finalizer command failed (exit ${finalized.exitCode})`);
        return { kind: "blocked", reason: "finalizer_failed", judgeText: redact(judgeTextFinal) };
      }
      return await completeAsDone(
        workerText,
        `\nJudge: PASS\nFinalizer output:\n${tail(finalized.stdout, 4000)}`,
        judgeTextFinal,
        { branchPushed: true },
      );
    }

    return await completeAsDone(workerText, "\nJudge: PASS", judgeTextFinal, { branchPushed: true });
  } finally {
    timeoutController.cancel();
  }
}
