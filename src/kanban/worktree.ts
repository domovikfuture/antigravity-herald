// Git worktree manager for kanban tasks (spec section 5.3).
//
// Thin async wrappers around deterministic daemon-side `git` commands run via
// Bun.spawn. Every git invocation uses the sanitized environment from
// buildSafeAcpEnv() so hub secrets (TELEGRAM_BOT_TOKEN, DAEMON_TOKEN) are never
// inherited by git or its credential helpers. Pushes never use --force and are
// refused outright for default-looking branch names.

import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import type { WorktreeSetupConfig } from "../config";
import { buildSafeAcpEnv } from "../acp/env";
import { redactSecrets } from "../redact";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EnsureTaskWorktreeOptions {
  taskId: string;
  project: { slug: string; paths: string[]; defaultBranch: string };
  /** "worktree" (default) creates/reuses an isolated git worktree; "dir" reuses an existing checkout as-is. */
  workspaceKind?: "worktree" | "dir";
  /** Required for "dir": an existing checkout directory. */
  workspacePath?: string | null;
  /** Reuse this existing branch when the worktree is missing; default `herald/<taskId>`. */
  branchName?: string | null;
  /** Default `<repo>/.worktrees`. */
  worktreesDir?: string;
  /** Default true: best-effort `git fetch origin <defaultBranch>` when an origin remote exists. */
  fetch?: boolean;
}

export interface TaskWorktree {
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  repoPath: string;
  reused: boolean;
}

export interface GitRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
}

// ---------------------------------------------------------------------------
// runGit
// ---------------------------------------------------------------------------

let cachedGitEnv: Record<string, string> | null = null;

/** Sanitized child env (computed once); hub secret keys are stripped. */
function gitEnv(): Record<string, string> {
  if (cachedGitEnv === null) {
    cachedGitEnv = buildSafeAcpEnv();
  }
  return cachedGitEnv;
}

/** Runs one `git` command in `cwd`, returning exit code and captured output. */
export async function runGit(
  cwd: string,
  args: string[],
  opts?: { maxStdoutBytes?: number },
): Promise<GitRunResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const maxStdoutBytes = opts?.maxStdoutBytes;
  if (maxStdoutBytes === undefined) {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout, stderr };
  }

  const limit = Math.max(0, maxStdoutBytes);
  let stdoutTruncated = false;
  const readStdoutBounded = async (): Promise<string> => {
    const reader = proc.stdout.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;
        const remaining = limit - total;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
          }
          stdoutTruncated = true;
          try {
            proc.kill();
          } catch {
            // Process already exited.
          }
          void reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released or cancelled.
      }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  };

  const [stdout, stderr] = await Promise.all([
    readStdoutBounded(),
    new Response(proc.stderr).text().catch(() => ""),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr, stdoutTruncated };
}

/** Like runGit but throws a descriptive error on non-zero exit. */
async function runGitOk(cwd: string, args: string[], label: string): Promise<GitRunResult> {
  const result = await runGit(cwd, args);
  if (result.exitCode !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim() || "no output").slice(0, 2000);
    throw new Error(`git ${label} failed (exit ${result.exitCode}): ${detail}`);
  }
  return result;
}

/** Symlink-tolerant absolute path comparison. */
function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/** Replaces every character outside [A-Za-z0-9._/-] with "-". */
export function sanitizeBranchName(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._/-]/g, "-");
}

/** True when the branch name looks like a repository default branch. */
function isDefaultLookingBranch(branchName: string): boolean {
  const short = branchName.split("/").filter((part) => part.length > 0).pop() ?? branchName;
  return short === "main" || short === "master";
}

interface WorktreeListEntry {
  path: string;
  branch: string | null;
}

/** Parses `git worktree list --porcelain` output into entries. */
function parseWorktreeList(raw: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current !== null) entries.push(current);
      current = { path: line.slice("worktree ".length).trim(), branch: null };
    } else if (line.startsWith("branch ") && current !== null) {
      current.branch = line.slice("branch ".length).trim();
    } else if (line.trim().length === 0 && current !== null) {
      entries.push(current);
      current = null;
    }
  }
  if (current !== null) entries.push(current);
  return entries;
}

// ---------------------------------------------------------------------------
// ensureTaskWorktree
// ---------------------------------------------------------------------------

/**
 * Prepares (or reuses) the workspace for a task.
 *
 * - "dir": the task owns an existing checkout; it is used as-is (never creates
 *   worktrees or branches).
 * - "worktree" (default): `<repo>/.worktrees/<taskId>` on branch
 *   `herald/<taskId>` (or the provided branch). Existing registrations are
 *   reused; existing branches are re-attached after a prune; otherwise a new
 *   branch is created off `defaultBranch`. `.worktrees/` is added to
 *   `.git/info/exclude` (the tracked `.gitignore` is never touched).
 */
export async function ensureTaskWorktree(opts: EnsureTaskWorktreeOptions): Promise<TaskWorktree> {
  const repoPath = opts.project.paths[0];
  if (repoPath === undefined || repoPath.length === 0) {
    throw new Error(`Project ${opts.project.slug} has no repository paths configured`);
  }
  const kind = opts.workspaceKind ?? "worktree";

  if (kind === "dir") {
    const workspacePath = opts.workspacePath ?? "";
    if (workspacePath.length === 0) {
      throw new Error(`Task ${opts.taskId} needs workspacePath for workspaceKind "dir"`);
    }
    let stat;
    try {
      stat = statSync(workspacePath);
    } catch {
      throw new Error(`Workspace path does not exist: ${workspacePath}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${workspacePath}`);
    }
    const head = await runGit(workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch =
      head.exitCode === 0 && head.stdout.trim().length > 0 && head.stdout.trim() !== "HEAD"
        ? head.stdout.trim()
        : (opts.branchName ?? undefined);
    if (branch === undefined || branch.length === 0) {
      throw new Error(`Workspace path is not a git checkout with a branch: ${workspacePath}`);
    }
    const headCommit = await runGitOk(workspacePath, ["rev-parse", "HEAD"], "rev-parse HEAD");
    return {
      worktreePath: workspacePath,
      branchName: branch,
      baseCommit: headCommit.stdout.trim(),
      repoPath,
      reused: true,
    };
  }

  // Kind "worktree" (default).
  const worktreesDir = opts.worktreesDir ?? join(repoPath, ".worktrees");
  const worktreePath = join(worktreesDir, opts.taskId);
  const desiredBranch = sanitizeBranchName(opts.branchName ?? `herald/${opts.taskId}`);

  // Best-effort fetch of the default branch when an origin remote exists.
  if (opts.fetch !== false) {
    const remotes = await runGit(repoPath, ["remote"]);
    const hasOrigin = remotes.stdout
      .split("\n")
      .map((line) => line.trim())
      .includes("origin");
    if (hasOrigin) {
      await runGit(repoPath, ["fetch", "origin", opts.project.defaultBranch]); // failures ignored
    }
  }

  const baseRef = await resolveDefaultBaseRef(repoPath, opts.project.defaultBranch);

  const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
  const registered = parseWorktreeList(listed.stdout).find((entry) => samePath(entry.path, worktreePath));

  let branchName: string;
  let reused: boolean;

  if (registered !== undefined) {
    const head = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head.exitCode !== 0) {
      throw new Error(`Registered worktree at ${worktreePath} is unreadable: ${head.stderr.trim()}`);
    }
    branchName = head.stdout.trim();
    reused = true;
  } else {
    mkdirSync(worktreesDir, { recursive: true });
    const branchExists = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${desiredBranch}`]);
    if (branchExists.exitCode === 0) {
      await runGitOk(repoPath, ["worktree", "add", worktreePath, desiredBranch], "worktree add");
    } else {
      await runGitOk(
        repoPath,
        ["worktree", "add", "--no-track", "-b", desiredBranch, worktreePath, baseRef],
        "worktree add -b",
      );
    }
    branchName = desiredBranch;
    reused = false;
  }

  // Ensure `.worktrees/` stays untracked without touching the tracked .gitignore.
  await ensureLocalExclude(repoPath, ".worktrees/");

  const baseCommit = await runGitOk(repoPath, ["rev-parse", baseRef], "rev-parse default branch");
  return {
    worktreePath,
    branchName,
    baseCommit: baseCommit.stdout.trim(),
    repoPath,
    reused,
  };
}

/**
 * Resolves the best base ref for creating a new task worktree: prefers
 * `origin/<defaultBranch>` when the remote branch has commits local does not
 * (behind or diverged), while keeping local `<defaultBranch>` when it is
 * absent on origin or at/ahead of origin (preserving unpushed local commits).
 */
export async function resolveDefaultBaseRef(repoPath: string, defaultBranch: string): Promise<string> {
  const remoteRef = `refs/remotes/origin/${defaultBranch}`;
  const hasRemote = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", remoteRef]);
  if (hasRemote.exitCode !== 0) return defaultBranch;

  const localRef = `refs/heads/${defaultBranch}`;
  const hasLocal = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", localRef]);
  if (hasLocal.exitCode !== 0) return `origin/${defaultBranch}`;

  const isAncestor = await runGit(repoPath, ["merge-base", "--is-ancestor", remoteRef, localRef]);
  return isAncestor.exitCode === 0 ? defaultBranch : `origin/${defaultBranch}`;
}

/**
 * Returns the currently checked-out branch name in `worktreePath`, or `null`
 * when detached (`HEAD`) or unreadable.
 */
export async function getCurrentWorktreeBranch(worktreePath: string): Promise<string | null> {
  const head = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head.exitCode !== 0) return null;
  const branch = head.stdout.trim();
  if (branch.length === 0 || branch === "HEAD") return null;
  return branch;
}

/** Appends a `.git/info/exclude` pattern (repo-root-relative) when missing. */
async function ensureLocalExclude(repoPath: string, pattern: string): Promise<void> {
  const excludePath = join(repoPath, ".git", "info", "exclude");
  let existing = "";
  try {
    const file = Bun.file(excludePath);
    existing = await file.text();
  } catch {
    existing = "";
  }
  const alreadyIgnored = existing
    .split(/\r?\n/)
    .some((line) => line.trim() === pattern);
  if (alreadyIgnored) return;
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await Bun.write(excludePath, `${existing}${prefix}${pattern}\n`);
}

// ---------------------------------------------------------------------------
// Diff / commits
// ---------------------------------------------------------------------------

/** Returns non-empty `git status --porcelain` lines for `worktreePath` (empty on error). */
export async function getDirtyFiles(worktreePath: string): Promise<string[]> {
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  return status.exitCode === 0
    ? status.stdout
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
    : [];
}

/** Commit subject lines and the three-dot diff of a task workspace vs baseRef. */
export async function getDiffAndCommits(
  worktreePath: string,
  baseRef: string,
  opts?: { maxDiffBytes?: number; preferredBaseRef?: string },
): Promise<{ diff: string; commits: string[]; dirtyFiles: string[]; diffTruncated?: boolean }> {
  const mergeBase = await runGit(worktreePath, ["merge-base", baseRef, "HEAD"]);
  let effectiveBase =
    mergeBase.exitCode === 0 && mergeBase.stdout.trim().length > 0
      ? mergeBase.stdout.trim()
      : baseRef;

  if (opts?.preferredBaseRef !== undefined && opts.preferredBaseRef.length > 0) {
    const preferredMb = await runGit(worktreePath, ["merge-base", opts.preferredBaseRef, "HEAD"]);
    const preferredCommit = preferredMb.exitCode === 0 ? preferredMb.stdout.trim() : "";
    if (preferredCommit.length > 0 && preferredCommit !== effectiveBase) {
      const isNewer = await runGit(worktreePath, ["merge-base", "--is-ancestor", effectiveBase, preferredCommit]);
      if (isNewer.exitCode === 0) {
        effectiveBase = preferredCommit;
      }
    }
  }

  const range = `${effectiveBase}..HEAD`;

  const log = await runGit(worktreePath, ["log", "--format=%h %s", range]);
  const commits =
    log.exitCode === 0
      ? log.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];

  const diff = await runGit(
    worktreePath,
    ["diff", `${effectiveBase}...HEAD`],
    opts?.maxDiffBytes !== undefined ? { maxStdoutBytes: opts.maxDiffBytes } : undefined,
  );
  const diffTruncated = diff.stdoutTruncated === true;
  const diffText = diff.exitCode === 0 || diffTruncated ? diff.stdout : "";

  const dirtyFiles = await getDirtyFiles(worktreePath);

  return { diff: diffText, commits, dirtyFiles, ...(diffTruncated ? { diffTruncated: true } : {}) };
}

export interface TaskDiffSnapshot {
  available: boolean;
  reason?: string;
  branch: string | null;
  baseBranch: string;
  diff: string;
  truncated: boolean;
  commits: string[];
  dirtyFiles: string[];
}

const DIFF_REDACT_MARGIN_BYTES = 4096;

/** Captures a bounded read-only diff snapshot for an existing task worktree. */
export async function getTaskDiffSnapshot(
  worktreePath: string,
  defaultBranch: string,
  maxDiffChars = 120_000,
  secretValues: string[] = [],
): Promise<TaskDiffSnapshot> {
  const redact = (value: string): string => redactSecrets(value, secretValues);
  const unavailable = (reason: string): TaskDiffSnapshot => ({
    available: false,
    reason: redact(reason).slice(0, 500),
    branch: null,
    baseBranch: defaultBranch,
    diff: "",
    truncated: false,
    commits: [],
    dirtyFiles: [],
  });
  try {
    if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
      return unavailable("worktree_missing");
    }
    const head = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head.exitCode !== 0) {
      const detail = head.stderr.trim() || head.stdout.trim() || "not_a_git_worktree";
      return unavailable(detail);
    }
    const rawBranch = head.stdout.trim();
    const branch = rawBranch.length > 0 ? redact(rawBranch) : null;
    const baseCheck = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", defaultBranch]);
    if (baseCheck.exitCode !== 0) {
      return {
        available: false,
        reason: "base_branch_missing",
        branch,
        baseBranch: defaultBranch,
        diff: "",
        truncated: false,
        commits: [],
        dirtyFiles: [],
      };
    }
    const limit = Math.max(0, maxDiffChars);
    const maxSecretLen = secretValues.reduce((max, s) => Math.max(max, s.length), 0);
    const margin = Math.max(DIFF_REDACT_MARGIN_BYTES, maxSecretLen);
    const { diff: rawDiff, commits: rawCommits, dirtyFiles: rawDirtyFiles, diffTruncated } = await getDiffAndCommits(
      worktreePath,
      defaultBranch,
      { maxDiffBytes: limit + margin },
    );
    let redactedDiff = redact(rawDiff);
    if (diffTruncated === true && maxSecretLen > 0) {
      // Guard against a secret straddling the pre-redaction byte boundary even if
      // earlier redactions shrank the output below `limit`.
      const safeEnd = Math.max(0, redactedDiff.length - maxSecretLen);
      redactedDiff = redactedDiff.slice(0, safeEnd);
    }
    const truncated = diffTruncated === true || redactedDiff.length > limit;
    const diff = redactedDiff.length > limit ? redactedDiff.slice(0, limit) : redactedDiff;
    return {
      available: true,
      branch,
      baseBranch: defaultBranch,
      diff,
      truncated,
      commits: rawCommits.map(redact),
      dirtyFiles: rawDirtyFiles.map(redact),
    };
  } catch (err) {
    return unavailable(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Push / merge / cleanup
// ---------------------------------------------------------------------------

/**
 * Returns `true` when `remote` is configured for push in the repository or
 * worktree, `false` when git confirms no such remote exists (exit 2). For
 * other git errors (e.g. exit 128 on a corrupt or missing repo) returns `true`
 * so the subsequent push surfaces the real git failure instead of silently
 * skipping.
 */
export async function hasGitRemote(
  worktreePath: string,
  remote: string = "origin",
): Promise<boolean> {
  const result = await runGit(worktreePath, ["remote", "get-url", "--push", remote]);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 2) return false;
  return true;
}

/**
 * `git push -u <remote> <branch>` from the worktree. Throws on non-zero exit.
 * Refuses (throws) for default-looking branches (main|master). Never uses --force.
 */
export async function pushBranch(
  worktreePath: string,
  branchName: string,
  remote: string = "origin",
): Promise<{ stdout: string; stderr: string }> {
  if (isDefaultLookingBranch(branchName)) {
    throw new Error(`Refusing to push default-looking branch "${branchName}"`);
  }
  const result = await runGitOk(worktreePath, ["push", "-u", remote, branchName], "push");
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Merges `branchName` into `baseRef` inside the main checkout (`repoPath`).
 * Refuses to run on a dirty checkout, checks out `baseRef` when needed, and
 * merges with `--no-ff` by default. Throws on non-zero exit. Never uses --force.
 */
export async function mergeBranchIntoBase(
  repoPath: string,
  branchName: string,
  baseRef: string,
  opts?: { noFF?: boolean },
): Promise<{ stdout: string; stderr: string }> {
  const status = await runGit(repoPath, ["status", "--porcelain"]);
  if (status.exitCode === 0 && status.stdout.trim().length > 0) {
    throw new Error(`Refusing to merge: the checkout at ${repoPath} is dirty`);
  }
  const current = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = current.stdout.trim();
  if (currentBranch !== baseRef) {
    await runGitOk(repoPath, ["checkout", baseRef], `checkout ${baseRef}`);
  }
  const args = ["merge", ...(opts?.noFF === false ? [] : ["--no-ff"]), branchName];
  const merge = await runGitOk(repoPath, args, "merge");
  return { stdout: merge.stdout, stderr: merge.stderr };
}

/**
 * Removes a task worktree (`git worktree remove --force`) and optionally
 * deletes its branch (`git branch -D`). Tolerates an already-removed path;
 * never deletes main/master and never touches the main checkout.
 */
export async function removeTaskWorktree(
  repoPath: string,
  worktreePath: string,
  opts?: { deleteBranch?: boolean },
): Promise<void> {
  const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
  const entry = parseWorktreeList(listed.stdout).find((candidate) => samePath(candidate.path, worktreePath));
  const branchRef = entry?.branch ?? null;

  await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]); // tolerated when already gone

  if (opts?.deleteBranch === true && branchRef !== null) {
    const short = branchRef.replace(/^refs\/heads\//, "");
    if (!isDefaultLookingBranch(short)) {
      await runGit(repoPath, ["branch", "-D", short]); // tolerated when already gone
    }
  }
}

export interface RunWorktreeSetupOptions {
  repoPath: string;
  worktreePath: string;
  setup: WorktreeSetupConfig;
  env: Record<string, string>;
  secrets: string[];
  signal?: AbortSignal;
  reused: boolean;
  onWarning?: (msg: string) => void;
}

/**
 * Runs deterministic per-project worktree setup BEFORE a worker starts:
 * - idempotently symlinks each safe relative path in `setup.symlinkFiles`
 *   from `repoPath` into `worktreePath` (rejecting absolute paths and `..`);
 * - runs `setup.setupCommand` once per worktree, guarded by a
 *   `.herald-setup-done` marker inside the worktree's git admin dir.
 */
export async function runWorktreeSetup(opts: RunWorktreeSetupOptions): Promise<void> {
  const { repoPath, worktreePath, setup, env, secrets, signal, onWarning } = opts;

  for (const rel of setup.symlinkFiles) {
    if (isAbsolute(rel)) {
      throw new Error(`worktreeSetup.symlinkFiles entry must be relative: ${rel}`);
    }
    const src = resolve(repoPath, rel);
    const dest = resolve(worktreePath, rel);
    if (!isInsideDirectory(repoPath, src) || !isInsideDirectory(worktreePath, dest)) {
      throw new Error(`worktreeSetup.symlinkFiles entry escapes workspace: ${rel}`);
    }
    if (!existsSync(src)) {
      onWarning?.(`worktreeSetup: source missing for symlink "${rel}", skipping`);
      continue;
    }
    let destExists = false;
    try {
      lstatSync(dest);
      destExists = true;
    } catch {
      destExists = false;
    }
    if (destExists) continue;
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest);
  }

  const command = setup.setupCommand?.trim() ?? "";
  if (command.length === 0) return;

  const gitDirRes = await runGit(worktreePath, ["rev-parse", "--git-dir"]);
  const adminDir =
    gitDirRes.exitCode === 0 && gitDirRes.stdout.trim().length > 0
      ? resolve(worktreePath, gitDirRes.stdout.trim())
      : worktreePath;
  const markerPath = join(adminDir, ".herald-setup-done");
  if (existsSync(markerPath)) return;

  const timeoutMs = Math.max(1, setup.timeoutSec) * 1000;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (err) rejectPromise(err);
      else resolvePromise();
    };
    const child = spawn("sh", ["-c", command], {
      cwd: worktreePath,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let outputTail = "";
    const pushOut = (chunk: Buffer) => {
      outputTail += chunk.toString("utf8");
      if (outputTail.length > 4000) outputTail = outputTail.slice(outputTail.length - 4000);
    };
    child.stdout?.on("data", pushOut);
    child.stderr?.on("data", pushOut);
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    };
    const onAbort = () => {
      killGroup();
      finish(new Error("worktreeSetup aborted"));
    };
    if (signal?.aborted) {
      killGroup();
      finish(new Error("worktreeSetup aborted"));
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      killGroup();
      finish(new Error(`worktreeSetup timed out after ${setup.timeoutSec}s`));
    }, timeoutMs);
    child.on("error", (err) => {
      finish(new Error(redactSecrets(`worktreeSetup failed to spawn: ${err.message}`, secrets)));
    });
    child.on("close", (code) => {
      if (code === 0) {
        try {
          writeFileSync(markerPath, `${new Date().toISOString()}\n`, "utf8");
        } catch {
          // Non-fatal marker write failure.
        }
        finish();
      } else {
        const excerpt = redactSecrets(outputTail.trim().slice(-600), secrets);
        finish(
          new Error(
            `worktreeSetup exited with code ${String(code)}${excerpt.length > 0 ? `: ${excerpt}` : ""}`,
          ),
        );
      }
    });
  });
}

/** True when `candidate` lives under `parentDir` (path-containment check; `..`/`../x` are outside, a `..x` sibling is not). */
export function isInsideDirectory(parentDir: string, candidate: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidate));
  const parentPrefix = `..${sep}`;
  return rel !== "" && rel !== ".." && !rel.startsWith(parentPrefix) && !isAbsolute(rel);
}
