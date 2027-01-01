import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureTaskWorktree,
  getDiffAndCommits,
  hasGitRemote,
  isInsideDirectory,
  mergeBranchIntoBase,
  pushBranch,
  removeTaskWorktree,
  runWorktreeSetup,
} from "../src/kanban/worktree";

// ---------------------------------------------------------------------------
// Offline git fixtures: temp bare origin + clone, all under mkdtemp dirs.
// ---------------------------------------------------------------------------

const GIT_AUTHOR = ["-c", "user.name=Hub Tests", "-c", "user.email=hub-test@example.invalid"];

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function gitSync(cwd: string, args: string[]): GitResult {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function expectOk(result: GitResult, label: string): void {
  if (result.exitCode !== 0) {
    throw new Error(`git ${label} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
  }
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(join(cwd, file), content);
  expectOk(gitSync(cwd, ["add", file]), "add");
  expectOk(gitSync(cwd, [...GIT_AUTHOR, "commit", "-m", message]), "commit");
}

const roots: string[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-worktree-test-"));
  roots.push(dir);
  return dir;
}

function setupRepo(): { root: string; originPath: string; repoPath: string; baseCommit: string } {
  const root = makeRoot();
  const originPath = join(root, "origin.git");
  expectOk(gitSync(root, ["init", "--bare", "--initial-branch=main", originPath]), "init --bare");
  const repoPath = join(root, "repo");
  expectOk(gitSync(root, ["clone", originPath, repoPath]), "clone");
  expectOk(gitSync(repoPath, ["config", "user.name", "Hub Tests"]), "config user.name");
  expectOk(gitSync(repoPath, ["config", "user.email", "hub-test@example.invalid"]), "config user.email");
  commitFile(repoPath, "README.md", "# sample project\n", "chore: initial commit");
  expectOk(gitSync(repoPath, ["push", "-u", "origin", "main"]), "push");
  const baseCommit = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();
  return { root, originPath, repoPath, baseCommit };
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// ensureTaskWorktree
// ---------------------------------------------------------------------------

describe("ensureTaskWorktree", () => {
  test("creates a worktree on a fresh branch off the default branch and ignores .worktrees", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };

    const wt = await ensureTaskWorktree({ taskId: "t_wt0001abcd", project });

    expect(wt.reused).toBe(false);
    expect(wt.worktreePath).toBe(join(repoPath, ".worktrees", "t_wt0001abcd"));
    expect(wt.branchName).toBe("herald/t_wt0001abcd");
    expect(wt.baseCommit).toBe(baseCommit);
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(gitSync(wt.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("herald/t_wt0001abcd");
    expect(gitSync(repoPath, ["worktree", "list", "--porcelain"]).stdout).toContain(wt.worktreePath);
    const exclude = readFileSync(join(repoPath, ".git", "info", "exclude"), "utf8");
    expect(exclude.split(".worktrees/").length - 1).toBe(1);
    // The pattern must be repo-root-relative: git ignores absolute patterns,
    // so the worktree directory must not show up as untracked.
    expect(gitSync(repoPath, ["status", "--porcelain"]).stdout).not.toContain(".worktrees");
  });

  test("reuses an already registered worktree", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };

    const first = await ensureTaskWorktree({ taskId: "t_wt0002abcd", project });
    const second = await ensureTaskWorktree({ taskId: "t_wt0002abcd", project });

    expect(second.reused).toBe(true);
    expect(second.worktreePath).toBe(first.worktreePath);
    expect(second.branchName).toBe(first.branchName);
    expect(second.baseCommit).toBe(baseCommit);
  });

  test("re-adds the existing branch after the worktree was pruned", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const taskId = "t_wt0003abcd";

    const first = await ensureTaskWorktree({ taskId, project });
    expectOk(gitSync(repoPath, ["worktree", "remove", "--force", first.worktreePath]), "worktree remove");
    expectOk(gitSync(repoPath, ["worktree", "prune"]), "worktree prune");
    expect(existsSync(first.worktreePath)).toBe(false);

    const again = await ensureTaskWorktree({ taskId, project });
    expect(again.branchName).toBe("herald/t_wt0003abcd");
    expect(again.baseCommit).toBe(baseCommit);
    expect(existsSync(again.worktreePath)).toBe(true);
    expect(gitSync(again.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("herald/t_wt0003abcd");
  });

  test("reuses an existing branch passed via branchName", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const taskId = "t_wt0004abcd";

    const first = await ensureTaskWorktree({ taskId, project });
    expectOk(gitSync(repoPath, ["worktree", "remove", "--force", first.worktreePath]), "worktree remove");
    expectOk(gitSync(repoPath, ["worktree", "prune"]), "worktree prune");

    const again = await ensureTaskWorktree({ taskId, project, branchName: "herald/t_wt0004abcd" });
    expect(again.branchName).toBe("herald/t_wt0004abcd");
    expect(again.baseCommit).toBe(baseCommit);
  });

  test("dir kind reuses the given checkout as-is and rejects a missing path", async () => {
    const { root } = setupRepo();
    const dirRepo = join(root, "plain");
    expectOk(gitSync(root, ["init", "--initial-branch=main", dirRepo]), "init");
    commitFile(dirRepo, "notes.txt", "plain checkout\n", "chore: seed");
    const head = gitSync(dirRepo, ["rev-parse", "HEAD"]).stdout.trim();
    const project = { slug: "plain", paths: [dirRepo], defaultBranch: "main" };

    const wt = await ensureTaskWorktree({ taskId: "t_dir0001abcd", project, workspaceKind: "dir", workspacePath: dirRepo });

    expect(wt.reused).toBe(true);
    expect(wt.worktreePath).toBe(dirRepo);
    expect(wt.branchName).toBe("main");
    expect(wt.baseCommit).toBe(head);
    expect(existsSync(join(dirRepo, ".worktrees"))).toBe(false);

    await expect(
      ensureTaskWorktree({ taskId: "t_dir0002abcd", project, workspaceKind: "dir", workspacePath: join(root, "missing") }),
    ).rejects.toThrow();
  });

  test("sanitizes branch names from untrusted input", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    // A provided branch name is reused as-is (after sanitizing); the
    // herald/<taskId> prefix only applies to the implicit default.
    const wt = await ensureTaskWorktree({ taskId: "t_wt0005abcd", project, branchName: "feature fix me!" });
    expect(wt.branchName).toBe("feature-fix-me-");
  });

  test("branches off updated origin/<defaultBranch> when local default branch is behind", async () => {
    const { root, originPath, repoPath, baseCommit } = setupRepo();
    const otherClone = join(root, "other");
    expectOk(gitSync(root, ["clone", originPath, otherClone]), "clone other");
    commitFile(otherClone, "upstream.txt", "from upstream\n", "feat: upstream commit");
    expectOk(gitSync(otherClone, ["push", "origin", "main"]), "push other");
    const originHead = gitSync(otherClone, ["rev-parse", "HEAD"]).stdout.trim();
    expect(originHead).not.toBe(baseCommit);

    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_wt0006origin", project });

    expect(wt.baseCommit).toBe(originHead);
    expect(gitSync(wt.worktreePath, ["rev-parse", "HEAD"]).stdout.trim()).toBe(originHead);
    expect(existsSync(join(wt.worktreePath, "upstream.txt"))).toBe(true);
    // Local checkout's main ref stays untouched.
    expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(baseCommit);
  });

  test("keeps local <defaultBranch> when it is ahead of origin/<defaultBranch>", async () => {
    const { repoPath } = setupRepo();
    commitFile(repoPath, "local-only.txt", "unpushed\n", "feat: unpushed local commit");
    const localHead = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();

    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_wt0007ahead", project });

    expect(wt.baseCommit).toBe(localHead);
    expect(gitSync(wt.worktreePath, ["rev-parse", "HEAD"]).stdout.trim()).toBe(localHead);
    expect(existsSync(join(wt.worktreePath, "local-only.txt"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getDiffAndCommits
// ---------------------------------------------------------------------------

describe("getDiffAndCommits", () => {
  test("returns empty results for a clean fresh worktree", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_diff0001ab", project });

    const clean = await getDiffAndCommits(wt.worktreePath, baseCommit);
    expect(clean.commits).toEqual([]);
    expect(clean.diff).toBe("");
    expect(clean.dirtyFiles).toEqual([]);
  });

  test("lists the commit, the diff, and dirty files", async () => {
    const { repoPath, baseCommit } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_diff0002ab", project });

    commitFile(wt.worktreePath, "feature.txt", "hello feature\n", "feat: add feature file");
    writeFileSync(join(wt.worktreePath, "scratch.txt"), "not committed\n");

    const result = await getDiffAndCommits(wt.worktreePath, baseCommit);
    expect(result.commits.length).toBe(1);
    expect(result.commits[0]).toContain("feat: add feature file");
    expect(result.diff).toContain("+hello feature");
    expect(result.dirtyFiles.length).toBe(1);
    expect(result.dirtyFiles[0]).toContain("scratch.txt");
  });
});

// ---------------------------------------------------------------------------
// hasGitRemote
// ---------------------------------------------------------------------------

describe("hasGitRemote", () => {
  test("returns true when origin exists (even if its URL is unreachable)", async () => {
    const { repoPath } = setupRepo();
    expect(await hasGitRemote(repoPath)).toBe(true);
    expectOk(gitSync(repoPath, ["remote", "set-url", "origin", "/nonexistent/origin.git"]), "remote set-url");
    expect(await hasGitRemote(repoPath)).toBe(true);
  });

  test("returns false when origin is not configured", async () => {
    const root = makeRoot();
    expectOk(gitSync(root, ["init", "--initial-branch=main"]), "init");
    expect(await hasGitRemote(root)).toBe(false);
    expectOk(gitSync(root, ["remote", "add", "upstream", "/nonexistent/upstream.git"]), "remote add upstream");
    expect(await hasGitRemote(root, "origin")).toBe(false);
    expect(await hasGitRemote(root, "upstream")).toBe(true);
  });

  test("returns true when directory is not a git repo so push surfaces the real error", async () => {
    const root = makeRoot();
    expect(await hasGitRemote(root)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// pushBranch
// ---------------------------------------------------------------------------

describe("pushBranch", () => {
  test("pushes the branch to origin without force", async () => {
    const { originPath, repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_push0001ab", project });
    commitFile(wt.worktreePath, "feature.txt", "content\n", "feat: feature work");

    const result = await pushBranch(wt.worktreePath, wt.branchName);
    expect(result.stderr).toContain("origin");
    expect(gitSync(originPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branchName}`]).exitCode).toBe(0);
  });

  test("refuses to push default-looking branches", async () => {
    const { repoPath } = setupRepo();
    await expect(pushBranch(repoPath, "main")).rejects.toThrow(/refus/i);
    await expect(pushBranch(repoPath, "master")).rejects.toThrow(/refus/i);
    await expect(pushBranch(repoPath, "origin/main")).rejects.toThrow(/refus/i);
  });

  test("throws on push failure", async () => {
    const { repoPath } = setupRepo();
    await expect(pushBranch(repoPath, "herald/nonexistent", "origin")).rejects.toThrow(/push failed/i);
  });
});

// ---------------------------------------------------------------------------
// mergeBranchIntoBase
// ---------------------------------------------------------------------------

describe("mergeBranchIntoBase", () => {
  test("merges the branch into the base branch in the main checkout", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_mrg00001ab", project });
    commitFile(wt.worktreePath, "feature.txt", "content\n", "feat: feature work");

    await mergeBranchIntoBase(repoPath, wt.branchName, "main");

    const log = gitSync(repoPath, ["log", "--format=%s", "main"]).stdout;
    expect(log).toContain("feature work");
    expect(gitSync(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("main");
  });

  test("refuses to run on a dirty checkout", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_mrg00002ab", project });
    commitFile(wt.worktreePath, "feature.txt", "content\n", "feat: feature work");

    writeFileSync(join(repoPath, "dirty.txt"), "uncommitted\n");
    await expect(mergeBranchIntoBase(repoPath, wt.branchName, "main")).rejects.toThrow(/dirty/i);
  });
});

// ---------------------------------------------------------------------------
// removeTaskWorktree
// ---------------------------------------------------------------------------

describe("removeTaskWorktree", () => {
  test("removes the worktree and the branch when asked, tolerating a missing path", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_rm000001ab", project });

    await removeTaskWorktree(repoPath, wt.worktreePath, { deleteBranch: true });

    expect(gitSync(repoPath, ["worktree", "list", "--porcelain"]).stdout).not.toContain("t_rm000001ab");
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branchName}`]).exitCode).not.toBe(0);

    // Tolerates an already-removed path.
    await expect(removeTaskWorktree(repoPath, wt.worktreePath)).resolves.toBeUndefined();
  });

  test("keeps the branch by default", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
    const wt = await ensureTaskWorktree({ taskId: "t_rm000002ab", project });

    await removeTaskWorktree(repoPath, wt.worktreePath);

    expect(gitSync(repoPath, ["worktree", "list", "--porcelain"]).stdout).not.toContain("t_rm000002ab");
    expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branchName}`]).exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// isInsideDirectory
// ---------------------------------------------------------------------------

describe("isInsideDirectory", () => {
  test("only `..` and `../x` are outside; a `..x` sibling prefix stays inside", () => {
    const root = "/work/repo/.worktrees";
    expect(isInsideDirectory(root, join(root, "t_1"))).toBe(true);
    expect(isInsideDirectory(root, join(root, "t_1", "nested", "file.ts"))).toBe(true);
    expect(isInsideDirectory(root, join(root, "..notes"))).toBe(true);
    expect(isInsideDirectory(root, join(root, "..notes", "x"))).toBe(true);
    expect(isInsideDirectory(root, root)).toBe(false); // the parent itself is not "inside"
    expect(isInsideDirectory(root, join(root, ".."))).toBe(false);
    expect(isInsideDirectory(root, join(root, "..", "elsewhere"))).toBe(false);
    expect(isInsideDirectory(root, "/work/other")).toBe(false);
  });

  test("getDiffAndCommits uses preferredBaseRef merge-base when branch moved onto a newer base commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-wt-prefbase-"));
    try {
      gitSync(repo, ["init", "-b", "main"]);
      gitSync(repo, ["config", "user.name", "Test"]);
      gitSync(repo, ["config", "user.email", "test@example.com"]);
      writeFileSync(join(repo, "base.txt"), "v1\n");
      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "initial"]);
      const oldBase = gitSync(repo, ["rev-parse", "HEAD"]).stdout.trim();

      writeFileSync(join(repo, "upstream.txt"), "upstream change\n");
      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "upstream commit"]);
      gitSync(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

      gitSync(repo, ["checkout", "-b", "feat/task"]);
      writeFileSync(join(repo, "feature.txt"), "feature change\n");
      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "feature commit"]);

      const res = await getDiffAndCommits(repo, oldBase, { preferredBaseRef: "origin/main" });
      expect(res.commits).toEqual([expect.stringContaining("feature commit")]);
      expect(res.diff).toContain("feature.txt");
      expect(res.diff).not.toContain("upstream.txt");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// runWorktreeSetup (v0.6.0)
// ---------------------------------------------------------------------------

describe("runWorktreeSetup", () => {
  test("creates idempotent relative symlinks, rejects traversal, and runs setupCommand once", async () => {
    const { repoPath } = setupRepo();
    writeFileSync(join(repoPath, ".env.local"), "FOO=bar\n");
    const wt = await ensureTaskWorktree({
      taskId: "t_setup1",
      project: { slug: "demo", paths: [repoPath], defaultBranch: "main" },
      fetch: false,
    });
    const counterFile = join(wt.worktreePath, ".setup-runs");
    const setup = {
      symlinkFiles: [".env.local"],
      setupCommand: `printf x >> "${counterFile}"`,
      timeoutSec: 30,
    };

    await runWorktreeSetup({
      repoPath,
      worktreePath: wt.worktreePath,
      setup,
      reused: false,
      env: process.env as Record<string, string>,
      secrets: [],
    });
    expect(lstatSync(join(wt.worktreePath, ".env.local")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(wt.worktreePath, ".env.local"), "utf8")).toBe("FOO=bar\n");
    expect(readFileSync(counterFile, "utf8")).toBe("x");

    // Second invocation is idempotent: symlink stays valid and setupCommand is skipped via marker.
    await runWorktreeSetup({
      repoPath,
      worktreePath: wt.worktreePath,
      setup,
      reused: true,
      env: process.env as Record<string, string>,
      secrets: [],
    });
    expect(lstatSync(join(wt.worktreePath, ".env.local")).isSymbolicLink()).toBe(true);
    expect(readFileSync(counterFile, "utf8")).toBe("x");

    await expect(
      runWorktreeSetup({
        repoPath,
        worktreePath: wt.worktreePath,
        setup: { symlinkFiles: ["/etc/hosts"], setupCommand: "", timeoutSec: 10 },
        reused: true,
        env: process.env as Record<string, string>,
        secrets: [],
      }),
    ).rejects.toThrow("must be relative");

    await expect(
      runWorktreeSetup({
        repoPath,
        worktreePath: wt.worktreePath,
        setup: { symlinkFiles: ["../outside.env"], setupCommand: "", timeoutSec: 10 },
        reused: true,
        env: process.env as Record<string, string>,
        secrets: [],
      }),
    ).rejects.toThrow("escapes workspace");
  });
});
