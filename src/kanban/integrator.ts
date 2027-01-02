// Single-Pass Merge Queue & Auto-Integrator (v0.20.0).
//
// Eliminates manual branch merging in chat for `single-pass` worktree tasks
// (especially with `runtime.maxInProgress > 1`):
// - RepoMergeQueue serializes landing per canonical `repoPath` strictly one at
//   a time (FIFO async mutex).
// - Verifies >= 1 commit ahead of `defaultBranch` and a clean main checkout on
//   `defaultBranch` before mutating anything; otherwise emits `merge_skipped`
//   and leaves the committed task branch intact.
// - On clean `git merge --no-ff`: removes the task worktree, deletes the merged
//   branch with `git branch -d`, marks the worktree pruned, and emits
//   `branch_merged` with the merge commit SHA.
// - On merge conflict: immediately runs `git merge --abort` in the main
//   checkout (main stays 100% clean), releases the lock, runs 1 bounded
//   conflict-resolution pass inside the isolated task worktree using a
//   dedicated `integrator` ACP turn, then re-acquires the lock for the final
//   clean merge. If resolution fails or conflicts remain, aborts cleanly,
//   restores the task branch untouched, leaves main spotless, and returns a
//   `blocked` outcome with a clear conflict summary.

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { redactSecrets } from "../redact";
import {
  insertTaskEvent,
  markTaskWorktreePruned,
  MAX_JUDGE_TASK_BODY_CHARS,
  type TaskRecord,
} from "./state";
import {
  getDiffAndCommits,
  getDirtyFiles,
  getTaskDiffSnapshot,
  isInsideDirectory,
  runGit,
  type TaskDiffSnapshot,
} from "./worktree";

// ---------------------------------------------------------------------------
// Canonical path & per-repo Merge Queue
// ---------------------------------------------------------------------------

/** Canonicalizes a repository path (symlink-tolerant) for mutex keying. */
export function canonicalRepoKey(repoPath: string): string {
  try {
    return realpathSync(repoPath);
  } catch {
    return resolve(repoPath);
  }
}

/**
 * Async FIFO mutex keyed by canonical `repoPath`. Ensures concurrent
 * single-pass workers land into `defaultBranch` strictly one at a time.
 */
export class RepoMergeQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly counts = new Map<string, number>();

  /** Serializes `fn` behind all earlier queued work for the same canonical `repoPath`. */
  async run<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const key = canonicalRepoKey(repoPath);
    const prev = this.tails.get(key) ?? Promise.resolve();
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);

    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const next = prev.then(() => gate);
    this.tails.set(key, next);

    await prev;
    try {
      return await fn();
    } finally {
      const remaining = (this.counts.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.counts.delete(key);
      } else {
        this.counts.set(key, remaining);
      }
      release();
      if (this.tails.get(key) === next) {
        this.tails.delete(key);
      }
    }
  }

  /** Number of active + queued operations for `repoPath` (diagnostics/tests). */
  pendingCount(repoPath: string): number {
    return this.counts.get(canonicalRepoKey(repoPath)) ?? 0;
  }
}

/** Shared default queue used when a caller does not inject its own instance. */
export const defaultRepoMergeQueue = new RepoMergeQueue();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface IntegratorPromptInput {
  task: TaskRecord;
  branchName: string;
  defaultBranch: string;
  worktreePath: string;
  conflictedFiles: string[];
}

export type IntegratorTurnResult =
  | { ok: true; text: string }
  | { ok: false; cancelled?: boolean; reason: string };

export interface IntegrateSinglePassOptions {
  db: Database;
  task: TaskRecord;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  defaultBranch: string;
  baseCommit: string;
  secrets: string[];
  mergeQueue?: RepoMergeQueue;
  /** Baseline untracked/dirty files present before the worker ran (e.g. worktreeSetup symlinks). */
  baselineDirtyFiles?: ReadonlySet<string>;
  /** Launches one dedicated `integrator` ACP turn inside `worktreePath` to resolve conflicts. */
  runIntegratorTurn?: (input: {
    prompt: string;
    conflictedFiles: string[];
    worktreePath: string;
  }) => Promise<IntegratorTurnResult>;
  /** Optional deterministic checks re-run after conflict resolution before re-merging. */
  runRepoChecks?: (
    worktreePath: string,
  ) => Promise<Array<{ command: string; exitCode: number; output: string }>>;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  /** Unix seconds; default Math.floor(Date.now() / 1000). */
  now?: () => number;
  onStage?: (stage: "finalizer" | "integrator", info?: Record<string, unknown>) => void;
  onActivity?: (phase: "finalizer" | "integrator", summary: string) => void;
  onLog?: (message: string) => void;
}

export type IntegrateSinglePassResult =
  | {
      kind: "merged";
      mergeCommit: string;
      shortCommit: string;
      branchName: string;
      defaultBranch: string;
      resolvedConflicts: boolean;
      commits: string[];
      diffSnapshot: TaskDiffSnapshot | null;
      worktreeRemoved: boolean;
      branchDeleted: boolean;
    }
  | {
      kind: "skipped";
      reason: "no_commits_ahead" | "invalid_branch" | "main_wrong_branch" | "main_dirty" | "same_worktree";
      message: string;
    }
  | {
      kind: "blocked";
      reason: "merge_conflict" | "integrator_failed" | "merge_failed";
      conflictedFiles: string[];
      message: string;
    }
  | {
      kind: "stopped";
      reason: string;
    };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultNowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function samePath(a: string, b: string): boolean {
  return canonicalRepoKey(a) === canonicalRepoKey(b);
}

function isDefaultLookingBranch(branchName: string): boolean {
  const short = branchName.split("/").filter((part) => part.length > 0).pop() ?? branchName;
  return short === "main" || short === "master";
}

function isInsideDirectoryReal(parentDir: string, candidate: string): boolean {
  let realParent = resolve(parentDir);
  let realCandidate = resolve(candidate);
  try {
    realParent = realpathSync(parentDir);
  } catch {
    // Keep resolved path when parentDir does not exist yet.
  }
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    try {
      realCandidate = join(realpathSync(dirname(candidate)), basename(candidate));
    } catch {
      // Keep resolved path.
    }
  }
  return isInsideDirectory(realParent, realCandidate);
}

function shortTitleOf(title: string, secrets: string[], maxChars = 72): string {
  const cleaned = redactSecrets(title, secrets)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Builds the deterministic merge commit subject: `merge: <task-branch> (<short-title>)`. */
export function formatMergeCommitMessage(
  branchName: string,
  title: string,
  secrets: string[] = [],
): string {
  const shortTitle = shortTitleOf(title, secrets);
  const safeBranch = redactSecrets(branchName, secrets);
  return shortTitle.length > 0 ? `merge: ${safeBranch} (${shortTitle})` : `merge: ${safeBranch}`;
}

/** Builds the focused conflict-resolution prompt for the dedicated `integrator` ACP turn. */
export function buildIntegratorPrompt(input: IntegratorPromptInput): string {
  const files =
    input.conflictedFiles.length > 0
      ? input.conflictedFiles.map((file) => `- ${file}`).join("\n")
      : "- (run `git status` to list conflicted files)";
  const trimmedBody = input.task.body.trim();
  const bodyBlock =
    trimmedBody.length > 0
      ? trimmedBody.length <= MAX_JUDGE_TASK_BODY_CHARS
        ? trimmedBody
        : `${trimmedBody.slice(0, MAX_JUDGE_TASK_BODY_CHARS)}\n… [truncated ${trimmedBody.length - MAX_JUDGE_TASK_BODY_CHARS} chars]`
      : "(no body)";

  return [
    `You are the Auto-Integrator resolving a git merge conflict inside the isolated worktree for task ${input.task.id}.`,
    "",
    `Task id: ${input.task.id}`,
    `Title: ${input.task.title}`,
    `Task branch: ${input.branchName}`,
    `Target default branch: ${input.defaultBranch}`,
    `Worktree path: ${input.worktreePath}`,
    "",
    "Task context:",
    bodyBlock,
    "",
    `\`git merge ${input.defaultBranch}\` has already been started in this worktree and stopped with merge conflicts in:`,
    files,
    "",
    "Instructions:",
    "1. Work ONLY inside this worktree; never modify any other checkout.",
    `2. Inspect every conflicted file and resolve all conflict markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`), preserving both the \`${input.defaultBranch}\` changes and this task's intended behavior.`,
    "3. Run the repository's tests/typecheck/checks to confirm the merged result is green.",
    "4. Stage all resolved files (`git add`) and finish the merge commit (`git commit --no-edit`). Never use `--no-verify` and never force-push.",
    "5. If the conflict cannot be resolved safely or checks fail, do NOT commit broken code — explain what is conflicting so the task can be blocked for human review.",
    "6. End with a short summary of how you resolved the conflict and which checks ran.",
    "",
  ].join("\n");
}

async function countCommitsAhead(
  cwd: string,
  baseRef: string,
  branchName: string,
): Promise<number> {
  const res = await runGit(cwd, ["rev-list", "--count", `${baseRef}..${branchName}`]);
  if (res.exitCode !== 0) return 0;
  const parsed = Number.parseInt(res.stdout.trim(), 10);
  return Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
}

async function listConflictedFiles(cwd: string): Promise<string[]> {
  const res = await runGit(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  if (res.exitCode !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function hasMergeInProgress(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  return res.exitCode === 0;
}

async function hasRebaseInProgress(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]);
  return res.exitCode === 0;
}

/** Ensures the main checkout is 100% clean after a failed merge attempt. */
async function abortMergeOnMain(repoPath: string, expectedHeadSha: string): Promise<void> {
  if (await hasMergeInProgress(repoPath)) {
    await runGit(repoPath, ["merge", "--abort"]);
  }
  const stillMerging = await hasMergeInProgress(repoPath);
  const dirty = await getDirtyFiles(repoPath);
  if (stillMerging || dirty.length > 0) {
    // Only reset if HEAD did not move past expectedHeadSha.
    const curHead = (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
    if (curHead === expectedHeadSha) {
      await runGit(repoPath, ["reset", "--merge"]);
    }
  }
}

/** Restores the task worktree cleanly to its pre-integration commit without touching untracked baseline symlinks. */
async function restoreWorktreeCleanly(worktreePath: string, preIntegrationHead: string): Promise<void> {
  if (await hasMergeInProgress(worktreePath)) {
    await runGit(worktreePath, ["merge", "--abort"]);
  }
  if (await hasRebaseInProgress(worktreePath)) {
    await runGit(worktreePath, ["rebase", "--abort"]);
  }
  if (preIntegrationHead.length > 0) {
    const curHead = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    const stillMerging = await hasMergeInProgress(worktreePath);
    const trackedDirty = await runGit(worktreePath, ["status", "--porcelain", "--untracked-files=no"]);
    if (curHead !== preIntegrationHead || stillMerging || trackedDirty.stdout.trim().length > 0) {
      await runGit(worktreePath, ["reset", "--hard", preIntegrationHead]);
    }
  }
}

const CONFLICT_MARKER_RE = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/m;

function findRemainingConflictMarkers(worktreePath: string, files: readonly string[]): string[] {
  const offending: string[] = [];
  for (const rel of files) {
    const full = join(worktreePath, rel);
    if (!existsSync(full)) continue;
    try {
      const text = readFileSync(full, "utf8");
      if (CONFLICT_MARKER_RE.test(text)) {
        offending.push(rel);
      }
    } catch {
      // Unreadable or non-text file: skip marker scan.
    }
  }
  return offending;
}

async function cleanupMergedWorktreeAndBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  shortDefault: string,
): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
  let worktreeRemoved = false;
  const managedRoot = join(repoPath, ".worktrees");
  if (!samePath(worktreePath, repoPath) && isInsideDirectoryReal(managedRoot, worktreePath)) {
    const rm = await runGit(repoPath, ["worktree", "remove", worktreePath]);
    if (rm.exitCode === 0) {
      worktreeRemoved = true;
    } else {
      // Untracked worktreeSetup symlinks (e.g. node_modules) cause `git worktree remove`
      // without `--force` to refuse even though the branch is already safely merged.
      const rmForce = await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
      worktreeRemoved = rmForce.exitCode === 0 || !existsSync(worktreePath);
    }
  }

  let branchDeleted = false;
  if (
    branchName.length > 0 &&
    branchName !== shortDefault &&
    !isDefaultLookingBranch(branchName)
  ) {
    // Strictly `-d` (never `-D`) so git independently confirms the branch is fully merged.
    const del = await runGit(repoPath, ["branch", "-d", branchName]);
    branchDeleted = del.exitCode === 0;
  }

  return { worktreeRemoved, branchDeleted };
}

// ---------------------------------------------------------------------------
// integrateSinglePassBranch
// ---------------------------------------------------------------------------

type LockedMergeAttempt =
  | {
      status: "merged";
      mergeCommit: string;
      shortCommit: string;
      commits: string[];
      diffSnapshot: TaskDiffSnapshot | null;
      worktreeRemoved: boolean;
      branchDeleted: boolean;
    }
  | {
      status: "skipped";
      reason: "no_commits_ahead" | "main_wrong_branch" | "main_dirty";
      message: string;
    }
  | {
      status: "conflict";
      conflictedFiles: string[];
      detail: string;
    }
  | {
      status: "error";
      detail: string;
    }
  | {
      status: "stopped";
      reason: string;
    };

/**
 * Automatically lands a committed `single-pass` worktree branch into
 * `defaultBranch` under a per-repo serialized merge queue, recovering from
 * merge conflicts with at most 1 dedicated `integrator` pass inside the
 * isolated task worktree.
 */
export async function integrateSinglePassBranch(
  opts: IntegrateSinglePassOptions,
): Promise<IntegrateSinglePassResult> {
  const { db, task, repoPath, worktreePath, branchName, secrets } = opts;
  const queue = opts.mergeQueue ?? defaultRepoMergeQueue;
  const now = opts.now ?? defaultNowSec;
  const redact = (text: string): string => redactSecrets(text, secrets);
  const shortDefault = opts.defaultBranch.replace(/^refs\/heads\//, "").trim();
  const baselineDirty = opts.baselineDirtyFiles ?? new Set<string>();
  const isAborted = (): boolean => opts.signal?.aborted === true || opts.isCancelled?.() === true;

  // Pre-checks before acquiring the repo lock.
  if (
    branchName.trim().length === 0 ||
    shortDefault.length === 0 ||
    branchName === shortDefault ||
    isDefaultLookingBranch(branchName)
  ) {
    return {
      kind: "skipped",
      reason: "invalid_branch",
      message: `Branch "${branchName}" cannot be merged into "${shortDefault}"`,
    };
  }
  if (samePath(worktreePath, repoPath)) {
    return {
      kind: "skipped",
      reason: "same_worktree",
      message: "Workspace is the main repository checkout; auto-merge skipped",
    };
  }

  const initialAhead = await countCommitsAhead(repoPath, shortDefault, branchName);
  if (initialAhead <= 0) {
    return {
      kind: "skipped",
      reason: "no_commits_ahead",
      message: `No commits ahead of ${shortDefault}`,
    };
  }

  if (isAborted()) {
    return { kind: "stopped", reason: "cancelled" };
  }

  const commitMessage = formatMergeCommitMessage(branchName, task.title, secrets);

  const emitMergeSkipped = (
    reason: "main_wrong_branch" | "main_dirty",
    message: string,
    extra: Record<string, unknown>,
  ): void => {
    try {
      insertTaskEvent(
        db,
        task.id,
        "merge_skipped",
        {
          reason,
          branch: branchName,
          defaultBranch: shortDefault,
          message: redact(message),
          ...extra,
        },
        now(),
      );
    } catch {
      // Audit event failure must not crash integration.
    }
    opts.onActivity?.("finalizer", redact(message));
    opts.onLog?.(redact(`merge_skipped (${task.id}): ${message}`));
  };

  const emitConflictBlocked = (
    reason: "merge_conflict" | "integrator_failed" | "merge_failed",
    conflictedFiles: string[],
    message: string,
  ): void => {
    try {
      insertTaskEvent(
        db,
        task.id,
        "merge_conflict_blocked",
        {
          reason,
          branch: branchName,
          defaultBranch: shortDefault,
          conflictedFiles,
          message: redact(message),
        },
        now(),
      );
    } catch {
      // Audit event failure must not crash integration.
    }
    opts.onLog?.(redact(`merge blocked (${task.id}): ${message}`));
  };

  const tryMergeUnderLock = async (resolvedConflicts: boolean): Promise<LockedMergeAttempt> => {
    return await queue.run(repoPath, async () => {
      if (isAborted()) {
        return { status: "stopped", reason: "cancelled" };
      }

      // (a) Re-verify >= 1 commit ahead of defaultBranch under the lock.
      const ahead = await countCommitsAhead(repoPath, shortDefault, branchName);
      if (ahead <= 0) {
        return {
          status: "skipped",
          reason: "no_commits_ahead",
          message: `Branch ${branchName} has no commits ahead of ${shortDefault}`,
        };
      }

      // (b) Verify main checkout is on defaultBranch with a completely clean working tree.
      const headRes = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const currentBranch = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
      if (headRes.exitCode !== 0 || currentBranch !== shortDefault) {
        const message = `Main checkout is on "${currentBranch || "(detached/unknown)"}", expected "${shortDefault}" — leaving branch ${branchName} intact`;
        emitMergeSkipped("main_wrong_branch", message, { currentBranch: currentBranch || null });
        return { status: "skipped", reason: "main_wrong_branch", message };
      }

      const mainDirty = await getDirtyFiles(repoPath);
      const mainMerging = await hasMergeInProgress(repoPath);
      if (mainDirty.length > 0 || mainMerging) {
        const message = mainMerging
          ? `Main checkout has an in-progress merge — leaving branch ${branchName} intact`
          : `Main checkout has ${mainDirty.length} uncommitted change(s) — leaving branch ${branchName} intact`;
        emitMergeSkipped("main_dirty", message, {
          dirtyCount: mainDirty.length,
          mergeInProgress: mainMerging,
        });
        return { status: "skipped", reason: "main_dirty", message };
      }

      // Capture commits + diff snapshot BEFORE merging into defaultBranch (once merged,
      // defaultBranch...HEAD inside the worktree would be empty).
      const diffData = await getDiffAndCommits(worktreePath, shortDefault);
      const commits =
        diffData.commits.length > 0
          ? diffData.commits
          : (await getDiffAndCommits(worktreePath, opts.baseCommit)).commits;
      const snap = await getTaskDiffSnapshot(worktreePath, shortDefault, 120_000, secrets);
      const diffSnapshot = snap.available ? snap : null;

      const defaultHeadSha = (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
      opts.onActivity?.("finalizer", `Merging ${branchName} into ${shortDefault}`);

      const mergeRes = await runGit(repoPath, ["merge", "--no-ff", branchName, "-m", commitMessage]);
      if (mergeRes.exitCode === 0) {
        const mergeCommit = (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
        const shortCommit = mergeCommit.slice(0, 7);
        const { worktreeRemoved, branchDeleted } = await cleanupMergedWorktreeAndBranch(
          repoPath,
          worktreePath,
          branchName,
          shortDefault,
        );
        if (worktreeRemoved) {
          try {
            markTaskWorktreePruned(db, task.id, now());
          } catch {
            // Best-effort metadata update.
          }
        }
        try {
          insertTaskEvent(
            db,
            task.id,
            "branch_merged",
            {
              branch: branchName,
              defaultBranch: shortDefault,
              mergeCommit,
              shortCommit,
              resolvedConflicts,
              worktreeRemoved,
              branchDeleted,
            },
            now(),
          );
        } catch {
          // Audit event failure must not fail a landed merge.
        }
        opts.onActivity?.("finalizer", `Merged ${branchName} into ${shortDefault} (${shortCommit})`);
        opts.onLog?.(
          redact(
            `branch_merged (${task.id}): ${branchName} -> ${shortDefault} @ ${shortCommit}${resolvedConflicts ? " (conflicts resolved)" : ""}`,
          ),
        );
        return {
          status: "merged",
          mergeCommit,
          shortCommit,
          commits,
          diffSnapshot,
          worktreeRemoved,
          branchDeleted,
        };
      }

      // Merge failed: inspect conflicts and IMMEDIATELY abort on main so main stays 100% clean.
      const conflictedFiles = await listConflictedFiles(repoPath);
      const mergeOutput = `${mergeRes.stdout}\n${mergeRes.stderr}`.trim();
      const isConflict =
        conflictedFiles.length > 0 ||
        /\bCONFLICT\b|Automatic merge failed/i.test(mergeOutput);
      await abortMergeOnMain(repoPath, defaultHeadSha);

      if (isConflict) {
        return {
          status: "conflict",
          conflictedFiles,
          detail: redact(mergeOutput.slice(0, 1500)),
        };
      }
      return {
        status: "error",
        detail: redact(mergeOutput.slice(0, 1500) || `git merge exited with code ${mergeRes.exitCode}`),
      };
    });
  };

  // Attempt 1: acquire repo lock and try a direct clean merge.
  opts.onStage?.("finalizer", { action: "merge_queue", defaultBranch: shortDefault });
  opts.onActivity?.("finalizer", `Queued for merge into ${shortDefault}`);

  const first = await tryMergeUnderLock(false);
  if (first.status === "merged") {
    return {
      kind: "merged",
      mergeCommit: first.mergeCommit,
      shortCommit: first.shortCommit,
      branchName,
      defaultBranch: shortDefault,
      resolvedConflicts: false,
      commits: first.commits,
      diffSnapshot: first.diffSnapshot,
      worktreeRemoved: first.worktreeRemoved,
      branchDeleted: first.branchDeleted,
    };
  }
  if (first.status === "skipped") {
    return { kind: "skipped", reason: first.reason, message: first.message };
  }
  if (first.status === "stopped") {
    return { kind: "stopped", reason: first.reason };
  }
  if (first.status === "error") {
    const message = redact(
      `⏸ Task ${task.id} (${task.projectSlug}) blocked — automatic merge of ${branchName} into ${shortDefault} failed:\n${first.detail}`,
    );
    emitConflictBlocked("merge_failed", [], message);
    return { kind: "blocked", reason: "merge_failed", conflictedFiles: [], message };
  }

  // Attempt 1 hit conflicts (main has already been aborted cleanly and lock released).
  // Run 1 conflict-resolution integration pass inside the isolated task worktree.
  opts.onStage?.("integrator", {
    defaultBranch: shortDefault,
    conflictedFiles: first.conflictedFiles,
  });
  opts.onActivity?.(
    "integrator",
    `Merge conflict in ${first.conflictedFiles.length || "multiple"} file(s); starting Auto-Integrator`,
  );

  const preIntegrationHead = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  const targetDefaultSha = (await runGit(worktreePath, ["rev-parse", shortDefault])).stdout.trim();

  // Verify the worktree has no unexpected tracked dirty state before merging defaultBranch into it.
  const preWtDirty = (await getDirtyFiles(worktreePath)).filter((entry) => !baselineDirty.has(entry));
  if (preWtDirty.length > 0) {
    const fileList = first.conflictedFiles.length > 0 ? first.conflictedFiles.join(", ") : "(unknown)";
    const message = redact(
      `⏸ Task ${task.id} (${task.projectSlug}) blocked — merge conflict with ${shortDefault} (${fileList}) and worktree has uncommitted changes; branch ${branchName} left intact.`,
    );
    emitConflictBlocked("merge_conflict", first.conflictedFiles, message);
    return {
      kind: "blocked",
      reason: "merge_conflict",
      conflictedFiles: first.conflictedFiles,
      message,
    };
  }

  const wtMerge = await runGit(worktreePath, ["merge", "--no-edit", shortDefault]);
  if (wtMerge.exitCode !== 0) {
    const wtConflicted = await listConflictedFiles(worktreePath);
    const conflictedFiles = wtConflicted.length > 0 ? wtConflicted : first.conflictedFiles;
    const filesSummary =
      conflictedFiles.length > 0 ? conflictedFiles.map((f) => `• ${f}`).join("\n") : "• (see git status)";

    if (opts.runIntegratorTurn === undefined) {
      await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
      const message = redact(
        `⏸ Task ${task.id} (${task.projectSlug}) blocked — merge conflict landing ${branchName} into ${shortDefault} (no Auto-Integrator configured).\nConflicted files:\n${filesSummary}`,
      );
      emitConflictBlocked("merge_conflict", conflictedFiles, message);
      return { kind: "blocked", reason: "merge_conflict", conflictedFiles, message };
    }

    const previewFiles = conflictedFiles.slice(0, 4).join(", ");
    opts.onActivity?.(
      "integrator",
      `Resolving conflict${conflictedFiles.length === 1 ? "" : "s"} in ${previewFiles || shortDefault}${conflictedFiles.length > 4 ? "…" : ""}`,
    );

    const prompt = buildIntegratorPrompt({
      task,
      branchName,
      defaultBranch: shortDefault,
      worktreePath,
      conflictedFiles,
    });

    let turn: IntegratorTurnResult;
    try {
      turn = await opts.runIntegratorTurn({ prompt, conflictedFiles, worktreePath });
    } catch (err) {
      turn = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    if (isAborted() || (!turn.ok && turn.cancelled === true)) {
      await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
      return { kind: "stopped", reason: "cancelled" };
    }

    if (!turn.ok) {
      await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
      const message = redact(
        `⏸ Task ${task.id} (${task.projectSlug}) blocked — Auto-Integrator failed while resolving conflicts between ${branchName} and ${shortDefault}: ${turn.reason}\nConflicted files:\n${filesSummary}`,
      );
      emitConflictBlocked("integrator_failed", conflictedFiles, message);
      return { kind: "blocked", reason: "integrator_failed", conflictedFiles, message };
    }

    // Verify the integrator resolved all conflicts, committed cleanly, and actually merged targetDefaultSha.
    const remainingUnmerged = await listConflictedFiles(worktreePath);
    const stillMerging = await hasMergeInProgress(worktreePath);
    const stillRebasing = await hasRebaseInProgress(worktreePath);
    const remainingDirty = (await getDirtyFiles(worktreePath)).filter(
      (entry) => !baselineDirty.has(entry),
    );
    const markerFiles = findRemainingConflictMarkers(worktreePath, conflictedFiles);
    const ancestorCheck =
      targetDefaultSha.length > 0
        ? await runGit(worktreePath, ["merge-base", "--is-ancestor", targetDefaultSha, "HEAD"])
        : { exitCode: 0 };

    let verificationError: string | null = null;
    if (remainingUnmerged.length > 0) {
      verificationError = `Unresolved conflicts remain in: ${remainingUnmerged.join(", ")}`;
    } else if (stillMerging || stillRebasing) {
      verificationError = "Merge/rebase resolution was not committed in the worktree";
    } else if (ancestorCheck.exitCode !== 0) {
      verificationError = `${shortDefault} was not merged into ${branchName}`;
    } else if (markerFiles.length > 0) {
      verificationError = `Conflict markers still present in: ${markerFiles.join(", ")}`;
    } else if (remainingDirty.length > 0) {
      verificationError = `Worktree left with ${remainingDirty.length} uncommitted file(s) after resolution`;
    } else if (opts.runRepoChecks !== undefined) {
      const checks = await opts.runRepoChecks(worktreePath);
      const failedChecks = checks.filter((c) => c.exitCode !== 0);
      if (failedChecks.length > 0) {
        verificationError = `Checks failed after conflict resolution: ${failedChecks
          .map((c) => `${c.command} (exit ${c.exitCode})`)
          .join(", ")}`;
      }
    }

    if (verificationError !== null) {
      await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
      const reportExcerpt = turn.text.trim().slice(0, 1200);
      const message = redact(
        `⏸ Task ${task.id} (${task.projectSlug}) blocked — merge conflicts between ${branchName} and ${shortDefault} could not be resolved automatically (${verificationError}).\nConflicted files:\n${filesSummary}${reportExcerpt.length > 0 ? `\n\nIntegrator report:\n${reportExcerpt}` : ""}`,
      );
      emitConflictBlocked("merge_conflict", conflictedFiles, message);
      return { kind: "blocked", reason: "merge_conflict", conflictedFiles, message };
    }
  }

  // Attempt 2: re-acquire the repo lock and complete the clean merge into defaultBranch.
  if (isAborted()) {
    await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
    return { kind: "stopped", reason: "cancelled" };
  }

  opts.onStage?.("finalizer", { action: "merge_queue", defaultBranch: shortDefault, resolvedConflicts: true });
  opts.onActivity?.("finalizer", `Re-acquiring merge lock for ${branchName} → ${shortDefault}`);

  const second = await tryMergeUnderLock(true);
  if (second.status === "merged") {
    return {
      kind: "merged",
      mergeCommit: second.mergeCommit,
      shortCommit: second.shortCommit,
      branchName,
      defaultBranch: shortDefault,
      resolvedConflicts: true,
      commits: second.commits,
      diffSnapshot: second.diffSnapshot,
      worktreeRemoved: second.worktreeRemoved,
      branchDeleted: second.branchDeleted,
    };
  }
  if (second.status === "skipped") {
    return { kind: "skipped", reason: second.reason, message: second.message };
  }
  if (second.status === "stopped") {
    await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
    return { kind: "stopped", reason: second.reason };
  }

  // Still conflicted or errored after 1 round: main is already spotless; restore task branch untouched and block.
  await restoreWorktreeCleanly(worktreePath, preIntegrationHead);
  const finalConflicted =
    second.status === "conflict" && second.conflictedFiles.length > 0
      ? second.conflictedFiles
      : first.conflictedFiles;
  const filesSummary =
    finalConflicted.length > 0 ? finalConflicted.map((f) => `• ${f}`).join("\n") : "• (see git log/status)";
  const message = redact(
    `⏸ Task ${task.id} (${task.projectSlug}) blocked — merge conflicts remained when landing ${branchName} into ${shortDefault} after 1 Auto-Integrator round.\nConflicted files:\n${filesSummary}\n${second.detail}`,
  );
  emitConflictBlocked("merge_conflict", finalConflicted, message);
  return {
    kind: "blocked",
    reason: "merge_conflict",
    conflictedFiles: finalConflicted,
    message,
  };
}
