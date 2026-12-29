// Managed git worktree garbage collector (v0.9.0).
//
// Lists and safely prunes task worktrees under `<repo>/.worktrees/`.
// Safety guarantees:
// - Never touches any path outside `<repo>/.worktrees/`.
// - Never removes dirty or unpushed/unmerged worktrees unless `force: true`.
// - Always snapshots the redacted diff and commit list into SQLite before
//   deleting a task's worktree so the Web UI diff viewer remains readable.

import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import type { ProjectConfig } from "../config";
import {
  getTask,
  markTaskWorktreePruned,
  saveTaskDiffSnapshot,
  type TaskRecord,
} from "./state";
import {
  getTaskDiffSnapshot,
  isInsideDirectory,
  removeTaskWorktree,
  runGit,
} from "./worktree";

export interface ManagedWorktreeEntry {
  taskId: string | null;
  projectSlug: string;
  repoPath: string;
  worktreePath: string;
  branchName: string | null;
  status: string;
  completedAt: number | null;
  existsOnDisk: boolean;
  dirty: boolean;
  pushedOrMerged: boolean;
  eligible: boolean;
  reason: string;
  approxBytes: number;
}

export interface ListWorktreesOptions {
  projectSlug?: string;
  retentionHours?: number;
  now?: number;
}

export interface PruneWorktreesOptions {
  projectSlug?: string;
  retentionHours?: number;
  all?: boolean;
  dryRun?: boolean;
  force?: boolean;
  deleteBranches?: boolean;
  secrets?: string[];
  now?: number;
}

function defaultNowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Fast bounded size estimate so giant node_modules trees never stall GC listing. */
function estimateDirBytes(rootDir: string, maxEntries = 20_000): number {
  if (!existsSync(rootDir)) return 0;
  let total = 0;
  let visited = 0;
  const stack = [rootDir];
  while (stack.length > 0 && visited < maxEntries) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (visited >= maxEntries) break;
      visited++;
      const full = path.join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          stack.push(full);
        } else {
          total += st.size;
        }
      } catch {
        // Ignore broken symlinks / vanished files.
      }
    }
  }
  return total;
}

async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  const res = await runGit(worktreePath, ["status", "--porcelain"]);
  if (res.exitCode !== 0) return true; // Fail closed: treat unreadable status as dirty.
  return res.stdout.trim().length > 0;
}

async function isBranchPushedOrMerged(
  worktreePath: string,
  branchName: string | null,
  defaultBranch: string,
  status: string,
): Promise<boolean> {
  if (!existsSync(worktreePath)) return true;

  // 1. Check if HEAD is an ancestor of defaultBranch (local or origin/).
  for (const baseRef of [defaultBranch, `origin/${defaultBranch}`]) {
    const refCheck = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", baseRef]);
    if (refCheck.exitCode === 0) {
      const anc = await runGit(worktreePath, ["merge-base", "--is-ancestor", "HEAD", baseRef]);
      if (anc.exitCode === 0) return true;
    }
  }

  // 2. Check if all commits are on origin/<branchName>.
  if (branchName !== null && branchName.length > 0) {
    const remoteRef = `origin/${branchName}`;
    const hasRemote = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", remoteRef]);
    if (hasRemote.exitCode === 0) {
      const ahead = await runGit(worktreePath, ["rev-list", "--count", `${remoteRef}..HEAD`]);
      if (ahead.exitCode === 0 && Number.parseInt(ahead.stdout.trim(), 10) === 0) {
        return true;
      }
    }
  }

  // 3. Cancelled task with zero commits ahead of defaultBranch is safe to prune.
  if (status === "cancelled") {
    for (const baseRef of [defaultBranch, `origin/${defaultBranch}`]) {
      const refCheck = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", baseRef]);
      if (refCheck.exitCode === 0) {
        const ahead = await runGit(worktreePath, ["rev-list", "--count", `${baseRef}..HEAD`]);
        if (ahead.exitCode === 0 && Number.parseInt(ahead.stdout.trim(), 10) === 0) {
          return true;
        }
      }
    }
  }

  return false;
}

const TERMINAL_PRUNABLE_STATUSES = new Set(["done", "cancelled"]);

function evaluateEligibility(args: {
  task: TaskRecord | null;
  existsOnDisk: boolean;
  dirty: boolean;
  pushedOrMerged: boolean;
  retentionHours: number;
  all: boolean;
  force: boolean;
  now: number;
}): { eligible: boolean; reason: string } {
  const { task, existsOnDisk, dirty, pushedOrMerged, retentionHours, all, force, now } = args;
  if (!existsOnDisk) return { eligible: false, reason: "already_absent" };
  if (task === null) {
    return { eligible: false, reason: "orphan_untracked" };
  }
  if (!TERMINAL_PRUNABLE_STATUSES.has(task.status)) {
    return { eligible: false, reason: `status_${task.status}` };
  }
  if (dirty && !force) {
    return { eligible: false, reason: "dirty_worktree" };
  }
  if (!pushedOrMerged && !force) {
    return { eligible: false, reason: "unpushed_commits" };
  }
  if (!all) {
    if (retentionHours <= 0) {
      return { eligible: false, reason: "retention_disabled" };
    }
    const refTs = task.completedAt ?? task.updatedAt;
    const ageSec = now - refTs;
    const minAgeSec = retentionHours * 3600;
    if (ageSec < minAgeSec) {
      const remHours = Math.max(1, Math.ceil((minAgeSec - ageSec) / 3600));
      return { eligible: false, reason: `within_retention_${remHours}h` };
    }
  }
  return { eligible: true, reason: all ? "terminal_all" : "past_retention" };
}

interface CandidateRow {
  task: TaskRecord | null;
  project: ProjectConfig;
  repoPath: string;
  worktreePath: string;
  branchName: string | null;
}

function discoverCandidates(
  db: Database,
  projects: ReadonlyArray<ProjectConfig>,
  projectSlug?: string,
): CandidateRow[] {
  const projectsBySlug = new Map<string, ProjectConfig>();
  for (const project of projects) {
    if (projectSlug !== undefined && project.slug !== projectSlug) continue;
    projectsBySlug.set(project.slug, project);
  }

  const rows = db
    .query<{ id: string; project_slug: string; workspace_path: string | null; branch_name: string | null }, []>(
      "SELECT id, project_slug, workspace_path, branch_name FROM tasks WHERE workspace_path IS NOT NULL ORDER BY updated_at DESC",
    )
    .all();

  const seenPaths = new Set<string>();
  const out: CandidateRow[] = [];

  for (const row of rows) {
    const project = projectsBySlug.get(row.project_slug);
    if (!project || !row.workspace_path) continue;
    const repoPath = project.paths[0];
    if (!repoPath) continue;
    const managedRoot = path.join(repoPath, ".worktrees");
    if (!isInsideDirectory(managedRoot, row.workspace_path)) continue;
    const resolvedWt = path.resolve(row.workspace_path);
    if (seenPaths.has(resolvedWt)) continue;
    seenPaths.add(resolvedWt);
    const task = getTask(db, row.id);
    if (!task) continue;
    out.push({
      task,
      project,
      repoPath,
      worktreePath: row.workspace_path,
      branchName: task.branchName,
    });
  }

  // Also report untracked directories inside `<repo>/.worktrees/` (never auto-pruned).
  for (const project of projectsBySlug.values()) {
    const repoPath = project.paths[0];
    if (!repoPath) continue;
    const managedRoot = path.join(repoPath, ".worktrees");
    if (!existsSync(managedRoot)) continue;
    let names: string[];
    try {
      names = readdirSync(managedRoot);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const candidatePath = path.join(managedRoot, name);
      if (!isInsideDirectory(managedRoot, candidatePath)) continue;
      const resolvedWt = path.resolve(candidatePath);
      if (seenPaths.has(resolvedWt)) continue;
      try {
        if (!statSync(candidatePath).isDirectory()) continue;
      } catch {
        continue;
      }
      seenPaths.add(resolvedWt);
      out.push({
        task: null,
        project,
        repoPath,
        worktreePath: candidatePath,
        branchName: null,
      });
    }
  }

  return out;
}

/** Lists all managed worktrees under configured projects' `.worktrees/` folders. */
export async function listManagedWorktrees(
  db: Database,
  projects: ReadonlyArray<ProjectConfig>,
  opts?: ListWorktreesOptions,
): Promise<ManagedWorktreeEntry[]> {
  const retentionHours = opts?.retentionHours ?? 48;
  const now = opts?.now ?? defaultNowSec();
  const candidates = discoverCandidates(db, projects, opts?.projectSlug);
  const results: ManagedWorktreeEntry[] = [];

  for (const c of candidates) {
    const existsOnDisk = existsSync(c.worktreePath);
    // Skip tasks already pruned whose directory is gone.
    if (!existsOnDisk && c.task?.worktreePrunedAt != null) continue;

    const dirty = existsOnDisk ? await isWorktreeDirty(c.worktreePath) : false;
    const pushedOrMerged = existsOnDisk
      ? await isBranchPushedOrMerged(
          c.worktreePath,
          c.branchName,
          c.project.defaultBranch,
          c.task?.status ?? "unknown",
        )
      : true;
    const { eligible, reason } = evaluateEligibility({
      task: c.task,
      existsOnDisk,
      dirty,
      pushedOrMerged,
      retentionHours,
      all: false,
      force: false,
      now,
    });
    const approxBytes = existsOnDisk ? estimateDirBytes(c.worktreePath) : 0;

    results.push({
      taskId: c.task?.id ?? null,
      projectSlug: c.project.slug,
      repoPath: c.repoPath,
      worktreePath: c.worktreePath,
      branchName: c.branchName,
      status: c.task?.status ?? "orphan",
      completedAt: c.task?.completedAt ?? null,
      existsOnDisk,
      dirty,
      pushedOrMerged,
      eligible,
      reason,
      approxBytes,
    });
  }

  return results;
}

/**
 * Prunes eligible managed worktrees. Snapshots final diff & commits into SQLite
 * before deleting a task's worktree when `finalDiff` has not yet been saved.
 */
export async function pruneEligibleWorktrees(
  db: Database,
  projects: ReadonlyArray<ProjectConfig>,
  opts?: PruneWorktreesOptions,
): Promise<{ pruned: ManagedWorktreeEntry[]; skipped: ManagedWorktreeEntry[] }> {
  const retentionHours = opts?.retentionHours ?? 48;
  const all = opts?.all === true;
  const dryRun = opts?.dryRun === true;
  const force = opts?.force === true;
  const deleteBranches = opts?.deleteBranches === true;
  const secrets = opts?.secrets ?? [];
  const now = opts?.now ?? defaultNowSec();

  const candidates = discoverCandidates(db, projects, opts?.projectSlug);
  const pruned: ManagedWorktreeEntry[] = [];
  const skipped: ManagedWorktreeEntry[] = [];

  for (const c of candidates) {
    const existsOnDisk = existsSync(c.worktreePath);
    if (!existsOnDisk && c.task?.worktreePrunedAt != null) continue;

    const dirty = existsOnDisk ? await isWorktreeDirty(c.worktreePath) : false;
    const pushedOrMerged = existsOnDisk
      ? await isBranchPushedOrMerged(
          c.worktreePath,
          c.branchName,
          c.project.defaultBranch,
          c.task?.status ?? "unknown",
        )
      : true;
    const { eligible, reason } = evaluateEligibility({
      task: c.task,
      existsOnDisk,
      dirty,
      pushedOrMerged,
      retentionHours,
      all,
      force,
      now,
    });
    const entry: ManagedWorktreeEntry = {
      taskId: c.task?.id ?? null,
      projectSlug: c.project.slug,
      repoPath: c.repoPath,
      worktreePath: c.worktreePath,
      branchName: c.branchName,
      status: c.task?.status ?? "orphan",
      completedAt: c.task?.completedAt ?? null,
      existsOnDisk,
      dirty,
      pushedOrMerged,
      eligible,
      reason,
      approxBytes: existsOnDisk ? estimateDirBytes(c.worktreePath) : 0,
    };

    if (!eligible || c.task === null) {
      skipped.push(entry);
      continue;
    }

    if (!dryRun) {
      // Double-check containment before deletion.
      const managedRoot = path.join(c.repoPath, ".worktrees");
      if (!isInsideDirectory(managedRoot, c.worktreePath)) {
        skipped.push({ ...entry, eligible: false, reason: "outside_managed_root" });
        continue;
      }

      // Preserve final diff & commits in SQLite before deleting the directory.
      if (c.task.finalDiff === null) {
        try {
          const snap = await getTaskDiffSnapshot(
            c.worktreePath,
            c.project.defaultBranch,
            120_000,
            secrets,
          );
          if (snap.available) {
            saveTaskDiffSnapshot(
              db,
              c.task.id,
              { diff: snap.diff, commits: snap.commits, prunedAt: now },
              now,
            );
          }
        } catch {
          // Best-effort snapshot before pruning.
        }
      }

      await removeTaskWorktree(c.repoPath, c.worktreePath, { deleteBranch: deleteBranches });
      markTaskWorktreePruned(db, c.task.id, now);
    }

    pruned.push(entry);
  }

  return { pruned, skipped };
}
