import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { cancelTask, completeTask, createTask, failTask, getTask, startTask } from "../src/kanban/state";
import {
  assertGitRepository,
  checkGitRepository,
  cleanStaleWorktreesBlockingBranch,
  ensureTaskWorktree,
  getDiffAndCommits,
  hasGitRemote,
  isDefaultLookingBranch,
  isInsideDirectory,
  mergeBranchIntoBase,
  NotGitRepositoryError,
  pushBranch,
  removeTaskWorktree,
  runWorktreeSetup,
  sanitizeBranchName,
  validateExplicitBranchName,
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

  test("creates a worktree on an explicit ticket-style branch and falls back to herald/<taskId> when null/omitted", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };

    const explicit = await ensureTaskWorktree({
      taskId: "t_wt0005expl",
      project,
      branchName: "PROJ-123_fix/auth-forms-method-post",
    });
    expect(explicit.reused).toBe(false);
    expect(explicit.branchName).toBe("PROJ-123_fix/auth-forms-method-post");
    expect(gitSync(explicit.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe(
      "PROJ-123_fix/auth-forms-method-post",
    );

    const fallback = await ensureTaskWorktree({
      taskId: "t_wt0005null",
      project,
      branchName: null,
    });
    expect(fallback.branchName).toBe("herald/t_wt0005null");
    expect(gitSync(fallback.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe(
      "herald/t_wt0005null",
    );
  });

  test("ensureTaskWorktree rejects empty/blank and default-looking explicit branch names", async () => {
    const { repoPath } = setupRepo();
    const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };

    for (const bad of ["", "   ", "main", "master", "MAIN", "Master", "origin/main", "origin/MAIN", "refs/heads/master"]) {
      await expect(
        ensureTaskWorktree({ taskId: "t_wt0005bad0", project, branchName: bad }),
      ).rejects.toThrow();
    }
  });

  test("isDefaultLookingBranch and validateExplicitBranchName handle valid, default-looking, and malformed branches", () => {
    expect(isDefaultLookingBranch("main")).toBe(true);
    expect(isDefaultLookingBranch("master")).toBe(true);
    expect(isDefaultLookingBranch("MAIN")).toBe(true);
    expect(isDefaultLookingBranch("Master")).toBe(true);
    expect(isDefaultLookingBranch("origin/main")).toBe(true);
    expect(isDefaultLookingBranch("origin/MAIN")).toBe(true);
    expect(isDefaultLookingBranch("refs/heads/master")).toBe(true);
    expect(isDefaultLookingBranch("feat/main")).toBe(true);
    expect(isDefaultLookingBranch("PROJ-123_fix/auth-forms-method-post")).toBe(false);
    expect(isDefaultLookingBranch("feat/main-fix")).toBe(false);
    expect(isDefaultLookingBranch("herald/t_1234567890ab")).toBe(false);

    expect(sanitizeBranchName("PROJ-123_fix/auth-forms-method-post")).toBe("PROJ-123_fix/auth-forms-method-post");
    expect(validateExplicitBranchName("  PROJ-123_fix/auth-forms-method-post  ")).toBe(
      "PROJ-123_fix/auth-forms-method-post",
    );
    expect(validateExplicitBranchName("feat/custom-branch")).toBe("feat/custom-branch");
    expect(validateExplicitBranchName("feature fix me!")).toBe("feature-fix-me-");

    for (const empty of ["", "   ", "\t\n"]) {
      expect(() => validateExplicitBranchName(empty)).toThrow(/must not be empty/i);
    }
    for (const def of ["main", "master", "MAIN", "Master", "origin/main", "origin/MASTER", "refs/heads/main"]) {
      expect(() => validateExplicitBranchName(def)).toThrow(/default-looking/i);
    }
    for (const malformed of ["/leading", "trailing/", "a//b", "-starts-dash", "a..b", "feat/foo.lock", ".hidden"]) {
      expect(() => validateExplicitBranchName(malformed)).toThrow(/invalid branch name/i);
    }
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

// ---------------------------------------------------------------------------
// checkGitRepository / assertGitRepository / non-git fail-fast
// ---------------------------------------------------------------------------

describe("git repository validation", () => {
  test("checkGitRepository accepts normal repos and linked worktrees", async () => {
    const { repoPath } = setupRepo();
    expect(await checkGitRepository(repoPath)).toEqual({ ok: true });

    const wt = await ensureTaskWorktree({
      taskId: "t_gitcheck01",
      project: { slug: "sample", paths: [repoPath], defaultBranch: "main" },
    });
    // Linked worktrees use a `.git` file instead of a directory.
    expect(lstatSync(join(wt.worktreePath, ".git")).isFile()).toBe(true);
    expect(await checkGitRepository(wt.worktreePath)).toEqual({ ok: true });
  });

  test("checkGitRepository and assertGitRepository classify non-git, corrupt, missing, and file paths", async () => {
    const root = makeRoot();
    const umbrella = join(root, "pets");
    const subRepo = join(umbrella, "app");
    mkdirSync(subRepo, { recursive: true });
    expectOk(gitSync(subRepo, ["init", "--initial-branch=main"]), "init sub-repo");

    expect(await checkGitRepository(umbrella)).toEqual({ ok: false, reason: "not_git_repo" });
    await expect(assertGitRepository("pets", umbrella)).rejects.toThrow(NotGitRepositoryError);
    await expect(assertGitRepository("pets", umbrella)).rejects.toThrow(/not a git repository/i);
    await expect(assertGitRepository("pets", umbrella)).rejects.toThrow(/--project general/);

    const corrupt = join(root, "corrupt");
    mkdirSync(join(corrupt, ".git"), { recursive: true });
    expect(await checkGitRepository(corrupt)).toEqual({ ok: false, reason: "not_git_repo" });
    await expect(assertGitRepository("corrupt", corrupt)).rejects.toThrow(NotGitRepositoryError);

    const missing = join(root, "does-not-exist");
    expect(await checkGitRepository(missing)).toEqual({ ok: false, reason: "missing" });
    await expect(assertGitRepository("gone", missing)).rejects.toThrow(/does not exist/);

    const plainFile = join(root, "README.txt");
    writeFileSync(plainFile, "not a dir\n");
    expect(await checkGitRepository(plainFile)).toEqual({ ok: false, reason: "not_directory" });
    await expect(assertGitRepository("fileproj", plainFile)).rejects.toThrow(/not a directory/);
  });

  test("ensureTaskWorktree fails fast without raw exit 128 or stray .worktrees dir for non-git paths", async () => {
    const root = makeRoot();
    const umbrella = join(root, "pets");
    mkdirSync(join(umbrella, "subrepo"), { recursive: true });
    const project = { slug: "pets", paths: [umbrella], defaultBranch: "main" };

    let caught: unknown;
    try {
      await ensureTaskWorktree({ taskId: "t_nongit01ab", project });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotGitRepositoryError);
    const msg = (caught as Error).message;
    expect(msg).toContain('Project "pets" path is not a git repository');
    expect(msg).toContain(umbrella);
    expect(msg).toContain("--project general");
    expect(msg).not.toContain("exit 128");
    expect(existsSync(join(umbrella, ".worktrees"))).toBe(false);

    // Nested folder without .git inside a parent git repo must also fail fast.
    const { repoPath } = setupRepo();
    const nested = join(repoPath, "packages", "notes");
    mkdirSync(nested, { recursive: true });
    await expect(
      ensureTaskWorktree({
        taskId: "t_nested01ab",
        project: { slug: "notes", paths: [nested], defaultBranch: "main" },
      }),
    ).rejects.toThrow(NotGitRepositoryError);
    expect(existsSync(join(nested, ".worktrees"))).toBe(false);

    // dir mode with branchName on a non-git path must also throw NotGitRepositoryError (not raw rev-parse exit 128).
    await expect(
      ensureTaskWorktree({
        taskId: "t_nongitdir1",
        project,
        workspaceKind: "dir",
        workspacePath: umbrella,
        branchName: "feat/test",
      }),
    ).rejects.toThrow(NotGitRepositoryError);
  });
});

// ---------------------------------------------------------------------------
// cleanStaleWorktreesBlockingBranch & mergeBranchIntoBase stale auto-cleanup
// ---------------------------------------------------------------------------

describe("cleanStaleWorktreesBlockingBranch", () => {
  /** Moves main checkout onto a detached HEAD and checks out `defaultBranch` in a secondary worktree. */
  function holdDefaultBranchInWorktree(
    repoPath: string,
    worktreePath: string,
    defaultBranch = "main",
  ): void {
    expectOk(gitSync(repoPath, ["checkout", "--detach", defaultBranch]), "detach main checkout");
    mkdirSync(join(repoPath, ".worktrees"), { recursive: true });
    expectOk(gitSync(repoPath, ["worktree", "add", worktreePath, defaultBranch]), "worktree add defaultBranch");
  }

  test("auto-removes a clean done worktree holding defaultBranch and lets mergeBranchIntoBase land cleanly", async () => {
    const { repoPath } = setupRepo();
    const db = openDatabase(":memory:");
    try {
      const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
      const activeWt = await ensureTaskWorktree({ taskId: "t_active01ab", project });
      commitFile(activeWt.worktreePath, "feature.txt", "new feature\n", "feat: add feature");

      const doneTask = createTask(db, { projectSlug: "sample", title: "Old done task", workflow: "single-pass" }, 1000);
      const stalePath = join(repoPath, ".worktrees", doneTask.id);
      holdDefaultBranchInWorktree(repoPath, stalePath, "main");
      startTask(
        db,
        doneTask.id,
        { workspacePath: stalePath, branchName: "main", baseCommit: activeWt.baseCommit },
        1001,
      );
      completeTask(db, doneTask.id, "done", 1002);

      const logs: string[] = [];
      await mergeBranchIntoBase(repoPath, activeWt.branchName, "main", {
        db,
        currentTaskId: "t_active01ab",
        excludeWorktreePath: activeWt.worktreePath,
        onLog: (msg) => logs.push(msg),
      });

      // Stale done worktree was removed and logged; main checkout landed the feature commit.
      expect(existsSync(stalePath)).toBe(false);
      expect(gitSync(repoPath, ["worktree", "list", "--porcelain"]).stdout).not.toContain(doneTask.id);
      expect(gitSync(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("main");
      expect(gitSync(repoPath, ["log", "--format=%s", "main"]).stdout).toContain("feat: add feature");
      expect(logs.some((line) => line.includes("Auto-removed stale clean worktree") && line.includes(doneTask.id))).toBe(true);
      expect(getTask(db, doneTask.id)!.worktreePrunedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("auto-removes clean cancelled and untracked (orphan) managed worktrees holding a custom defaultBranch", async () => {
    const { repoPath } = setupRepo();
    expectOk(gitSync(repoPath, ["branch", "production", "main"]), "create production branch");
    const db = openDatabase(":memory:");
    try {
      // 1. Clean cancelled task holding `production`
      const cancelled = createTask(db, { projectSlug: "sample", title: "Cancelled task", workflow: "single-pass" }, 1000);
      const cancelledPath = join(repoPath, ".worktrees", cancelled.id);
      holdDefaultBranchInWorktree(repoPath, cancelledPath, "production");
      startTask(db, cancelled.id, { workspacePath: cancelledPath, branchName: "production", baseCommit: "HEAD" }, 1001);
      cancelTask(db, cancelled.id, "cli", 1002);

      const res1 = await cleanStaleWorktreesBlockingBranch({
        repoPath,
        defaultBranch: "production",
        db,
      });
      expect(res1.conflicts).toEqual([]);
      expect(res1.removed).toHaveLength(1);
      expect(res1.removed[0]!.taskId).toBe(cancelled.id);
      expect(existsSync(cancelledPath)).toBe(false);

      // 2. Clean untracked worktree (no task row in DB) holding `production`
      const orphanPath = join(repoPath, ".worktrees", "t_orphan99ab");
      holdDefaultBranchInWorktree(repoPath, orphanPath, "production");
      const res2 = await cleanStaleWorktreesBlockingBranch({
        repoPath,
        defaultBranch: "production",
        db,
      });
      expect(res2.conflicts).toEqual([]);
      expect(res2.removed).toHaveLength(1);
      expect(res2.removed[0]!.taskId).toBeNull();
      expect(existsSync(orphanPath)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("refuses safely and reports exact conflicting path when blocking worktree is dirty", async () => {
    const { repoPath } = setupRepo();
    const db = openDatabase(":memory:");
    try {
      const project = { slug: "sample", paths: [repoPath], defaultBranch: "main" };
      const activeWt = await ensureTaskWorktree({ taskId: "t_active02ab", project });
      commitFile(activeWt.worktreePath, "feature.txt", "feature\n", "feat: feature");

      const doneTask = createTask(db, { projectSlug: "sample", title: "Dirty done task", workflow: "single-pass" }, 1000);
      const dirtyPath = join(repoPath, ".worktrees", doneTask.id);
      holdDefaultBranchInWorktree(repoPath, dirtyPath, "main");
      startTask(db, doneTask.id, { workspacePath: dirtyPath, branchName: "main", baseCommit: activeWt.baseCommit }, 1001);
      completeTask(db, doneTask.id, "done", 1002);
      // Uncommitted file makes the worktree dirty.
      writeFileSync(join(dirtyPath, "wip.txt"), "do not lose me\n");

      const logs: string[] = [];
      await expect(
        mergeBranchIntoBase(repoPath, activeWt.branchName, "main", {
          db,
          currentTaskId: "t_active02ab",
          onLog: (msg) => logs.push(msg),
        }),
      ).rejects.toThrow(new RegExp(`${doneTask.id}.*dirty working tree`));

      // Dirty worktree and its uncommitted file MUST be preserved.
      expect(existsSync(dirtyPath)).toBe(true);
      expect(readFileSync(join(dirtyPath, "wip.txt"), "utf8")).toBe("do not lose me\n");
      expect(logs.some((line) => line.includes(doneTask.id) && line.includes("dirty working tree"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("refuses safely when blocking worktree belongs to an active or failed task, or sits outside .worktrees/", async () => {
    const { root, repoPath } = setupRepo();
    const db = openDatabase(":memory:");
    try {
      // 1. Active in_progress task holding main
      const inProg = createTask(db, { projectSlug: "sample", title: "Still running", workflow: "single-pass" }, 1000);
      const inProgPath = join(repoPath, ".worktrees", inProg.id);
      holdDefaultBranchInWorktree(repoPath, inProgPath, "main");
      startTask(db, inProg.id, { workspacePath: inProgPath, branchName: "main", baseCommit: "HEAD" }, 1001);

      const resActive = await cleanStaleWorktreesBlockingBranch({ repoPath, defaultBranch: "main", db });
      expect(resActive.removed).toEqual([]);
      expect(resActive.conflicts).toHaveLength(1);
      expect(resActive.conflicts[0]!.worktreePath).toContain(inProg.id);
      expect(resActive.conflicts[0]!.reason).toContain("in_progress");
      expect(existsSync(inProgPath)).toBe(true);

      // 2. Failed task holding main is also preserved (operator may inspect/retry)
      failTask(db, inProg.id, "boom", 1002);
      const resFailed = await cleanStaleWorktreesBlockingBranch({ repoPath, defaultBranch: "main", db });
      expect(resFailed.removed).toEqual([]);
      expect(resFailed.conflicts).toHaveLength(1);
      expect(resFailed.conflicts[0]!.reason).toContain("failed");
      expect(existsSync(inProgPath)).toBe(true);

      // Remove it cleanly so we can test an external (non-managed) worktree holding main.
      expectOk(gitSync(repoPath, ["worktree", "remove", inProgPath]), "remove temp wt");

      // 3. Worktree outside `<repo>/.worktrees/` is NEVER auto-removed
      const externalPath = join(root, "manual-worktree");
      expectOk(gitSync(repoPath, ["worktree", "add", externalPath, "main"]), "worktree add external");
      const resExternal = await cleanStaleWorktreesBlockingBranch({ repoPath, defaultBranch: "main", db });
      expect(resExternal.removed).toEqual([]);
      expect(resExternal.conflicts).toHaveLength(1);
      expect(resExternal.conflicts[0]!.worktreePath).toContain("manual-worktree");
      expect(resExternal.conflicts[0]!.reason).toContain("outside managed");
      expect(existsSync(externalPath)).toBe(true);
    } finally {
      db.close();
    }
  });
});
