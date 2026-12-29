import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { openDatabase } from "../src/db";
import {
  cancelTask,
  completeTask,
  createTask,
  getTask,
  startTask,
} from "../src/kanban/state";
import { ensureTaskWorktree, runGit } from "../src/kanban/worktree";
import { listManagedWorktrees, pruneEligibleWorktrees } from "../src/kanban/worktree-gc";

async function initTempRepo(): Promise<{ dir: string; repo: string; bareRemote: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "herald-wt-gc-"));
  const repo = path.join(dir, "repo");
  const bareRemote = path.join(dir, "remote.git");
  mkdirSync(repo, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });

  await runGit(bareRemote, ["init", "--bare", "-b", "main"]);
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.email", "test@example.com"]);
  await runGit(repo, ["config", "user.name", "Test"]);
  writeFileSync(path.join(repo, "README.md"), "hello\n");
  await runGit(repo, ["add", "."]);
  await runGit(repo, ["commit", "-m", "init"]);
  await runGit(repo, ["remote", "add", "origin", bareRemote]);
  await runGit(repo, ["push", "-u", "origin", "main"]);
  return { dir, repo, bareRemote };
}

describe("worktree-gc", () => {
  test("protects dirty and unpushed worktrees, prunes clean pushed worktrees and saves diff snapshot", async () => {
    const { dir, repo } = await initTempRepo();
    const db = openDatabase(":memory:");
    const project = {
      slug: "demo",
      name: "demo",
      paths: [repo],
      defaultBranch: "main",
      skillsRepo: "read" as const,
    };
    const now = 2_000_000_000;

    try {
      // 1. Clean + pushed done task past retention -> eligible & pruned with saved diff
      const tPushed = createTask(db, { projectSlug: "demo", title: "Pushed task", workflow: "single-pass" }, now - 200_000);
      const wtPushed = await ensureTaskWorktree({ taskId: tPushed.id, project, fetch: false });
      writeFileSync(path.join(wtPushed.worktreePath, "feature.txt"), "pushed change\n");
      await runGit(wtPushed.worktreePath, ["add", "feature.txt"]);
      await runGit(wtPushed.worktreePath, ["commit", "-m", "feat: add feature"]);
      await runGit(wtPushed.worktreePath, ["push", "-u", "origin", wtPushed.branchName]);
      startTask(db, tPushed.id, { workspacePath: wtPushed.worktreePath, branchName: wtPushed.branchName, baseCommit: wtPushed.baseCommit }, now - 200_000);
      completeTask(db, tPushed.id, "done", now - 200_000);

      // 2. Dirty done task -> skipped
      const tDirty = createTask(db, { projectSlug: "demo", title: "Dirty task", workflow: "single-pass" }, now - 200_000);
      const wtDirty = await ensureTaskWorktree({ taskId: tDirty.id, project, fetch: false });
      writeFileSync(path.join(wtDirty.worktreePath, "uncommitted.txt"), "wip\n");
      startTask(db, tDirty.id, { workspacePath: wtDirty.worktreePath, branchName: wtDirty.branchName, baseCommit: wtDirty.baseCommit }, now - 200_000);
      completeTask(db, tDirty.id, "done", now - 200_000);

      // 3. Unpushed done task -> skipped
      const tUnpushed = createTask(db, { projectSlug: "demo", title: "Unpushed task", workflow: "single-pass" }, now - 200_000);
      const wtUnpushed = await ensureTaskWorktree({ taskId: tUnpushed.id, project, fetch: false });
      writeFileSync(path.join(wtUnpushed.worktreePath, "local.txt"), "local only\n");
      await runGit(wtUnpushed.worktreePath, ["add", "local.txt"]);
      await runGit(wtUnpushed.worktreePath, ["commit", "-m", "local commit"]);
      startTask(db, tUnpushed.id, { workspacePath: wtUnpushed.worktreePath, branchName: wtUnpushed.branchName, baseCommit: wtUnpushed.baseCommit }, now - 200_000);
      completeTask(db, tUnpushed.id, "done", now - 200_000);

      // 4. Clean cancelled task within retention -> skipped by TTL, pruned with all: true
      const tCancel = createTask(db, { projectSlug: "demo", title: "Cancelled task", workflow: "single-pass" }, now - 60);
      const wtCancel = await ensureTaskWorktree({ taskId: tCancel.id, project, fetch: false });
      startTask(db, tCancel.id, { workspacePath: wtCancel.worktreePath, branchName: wtCancel.branchName, baseCommit: wtCancel.baseCommit }, now - 60);
      cancelTask(db, tCancel.id, "cli", now - 30);

      const listed = await listManagedWorktrees(db, [project], { retentionHours: 48, now });
      expect(listed.length).toBe(4);
      const byId = new Map(listed.map((e) => [e.taskId, e]));
      expect(byId.get(tPushed.id)?.eligible).toBe(true);
      expect(byId.get(tDirty.id)?.reason).toBe("dirty_worktree");
      expect(byId.get(tUnpushed.id)?.reason).toBe("unpushed_commits");
      expect(byId.get(tCancel.id)?.reason.startsWith("within_retention_")).toBe(true);

      // Dry run removes nothing
      const dry = await pruneEligibleWorktrees(db, [project], { retentionHours: 48, dryRun: true, now });
      expect(dry.pruned.map((e) => e.taskId)).toEqual([tPushed.id]);
      expect(existsSync(wtPushed.worktreePath)).toBe(true);

      // Real prune removes only tPushed and saves its diff snapshot
      const pruned = await pruneEligibleWorktrees(db, [project], { retentionHours: 48, now });
      expect(pruned.pruned.map((e) => e.taskId)).toEqual([tPushed.id]);
      expect(existsSync(wtPushed.worktreePath)).toBe(false);
      expect(existsSync(wtDirty.worktreePath)).toBe(true);
      expect(existsSync(wtUnpushed.worktreePath)).toBe(true);
      expect(existsSync(wtCancel.worktreePath)).toBe(true);
      expect(existsSync(repo)).toBe(true);

      const afterPushed = getTask(db, tPushed.id)!;
      expect(afterPushed.worktreePrunedAt).toBe(now);
      expect(afterPushed.finalDiff).toContain("pushed change");
      expect(afterPushed.finalCommits.some((c) => c.includes("add feature"))).toBe(true);

      // `all: true` ignores TTL for cancelled task, still skips dirty & unpushed
      const prunedAll = await pruneEligibleWorktrees(db, [project], { retentionHours: 48, all: true, now });
      expect(prunedAll.pruned.map((e) => e.taskId)).toEqual([tCancel.id]);
      expect(existsSync(wtCancel.worktreePath)).toBe(false);
      expect(existsSync(wtDirty.worktreePath)).toBe(true);
      expect(existsSync(wtUnpushed.worktreePath)).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
