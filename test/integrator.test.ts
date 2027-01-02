import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { openDatabase } from "../src/db";
import { appConfigSchema, type AppConfig } from "../src/config";
import type {
  AcpTurnResult,
  AgentRunner,
  SendPromptOptions,
  StartSessionOptions,
  StartSessionResult,
} from "../src/acp/runner";
import {
  buildIntegratorPrompt,
  canonicalRepoKey,
  formatMergeCommitMessage,
  integrateSinglePassBranch,
  RepoMergeQueue,
} from "../src/kanban/integrator";
import {
  ApprovalBroker,
  runTaskPipeline,
  type TaskActivityEvent,
} from "../src/kanban/worker";
import { KanbanDispatcher } from "../src/kanban/dispatcher";
import { createTask, getTask, listTaskEvents, startTask } from "../src/kanban/state";
import { ensureTaskWorktree } from "../src/kanban/worktree";

// ---------------------------------------------------------------------------
// Offline temp git fixtures (pass inside git archive exports and Linux CI)
// ---------------------------------------------------------------------------

const SECRET = "integrator-secret-token-7x9";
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

function commitFile(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  expectOk(gitSync(cwd, ["add", file]), "add");
  expectOk(gitSync(cwd, [...GIT_AUTHOR, "commit", "-m", message]), "commit");
  return gitSync(cwd, ["rev-parse", "HEAD"]).stdout.trim();
}

const roots: string[] = [];

function setupTempRepo(opts?: { defaultBranch?: string }): { root: string; repoPath: string; defaultBranch: string } {
  const defaultBranch = opts?.defaultBranch ?? "main";
  const root = mkdtempSync(join(tmpdir(), "herald-integrator-test-"));
  roots.push(root);
  const repoPath = join(root, "repo");
  expectOk(gitSync(root, ["init", `--initial-branch=${defaultBranch}`, repoPath]), "init");
  expectOk(gitSync(repoPath, ["config", "user.name", "Hub Tests"]), "config user.name");
  expectOk(gitSync(repoPath, ["config", "user.email", "hub-test@example.invalid"]), "config user.email");
  commitFile(repoPath, "README.md", "# sample repo\n", "chore: initial commit");
  return { root, repoPath, defaultBranch };
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Minimal scripted AgentRunner for offline pipeline tests
// ---------------------------------------------------------------------------

class ScriptedRunner implements AgentRunner {
  readonly startCalls: StartSessionOptions[] = [];
  readonly prompts: string[] = [];
  readonly closedSessions: string[] = [];
  closed = false;
  lastCwd = "";
  private sessionSeq = 0;

  constructor(
    private readonly onPrompt: (args: {
      sessionId: string;
      cwd: string;
      prompt: string;
      opts?: SendPromptOptions;
    }) => Promise<string> | string,
  ) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    this.lastCwd = opts.cwd;
    return {
      sessionId: `s_${++this.sessionSeq}`,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    };
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    _opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] },
  ): Promise<StartSessionResult> {
    this.lastCwd = cwd;
    return {
      sessionId,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    };
  }

  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push(prompt);
    const text = await this.onPrompt({ sessionId, cwd: this.lastCwd, prompt, opts });
    return { sessionId, stopReason: "end_turn", text, cancelled: false };
  }

  async cancel(_sessionId: string): Promise<void> {}

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function makeConfig(repoPath: string, defaultBranch = "main"): AppConfig {
  return appConfigSchema.parse({
    profile: "test",
    projects: [{ slug: "sample", name: "Sample", paths: [repoPath], defaultBranch }],
    execution: { mode: "single-pass", maxJudgeRounds: 2, finalizerCommand: "" },
    runtime: { maxInProgress: 2 },
  });
}

function makeHomeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-integrator-home-"));
  roots.push(dir);
  return dir;
}

const TEST_TIMEOUT_MS = 25_000;

// ---------------------------------------------------------------------------
// Unit tests: helpers & RepoMergeQueue
// ---------------------------------------------------------------------------

describe("RepoMergeQueue & helpers", () => {
  test("formatMergeCommitMessage formats subject, collapses whitespace, and redacts secrets", () => {
    expect(formatMergeCommitMessage("herald/t_abc", "Add\n  merge   queue", [])).toBe(
      "merge: herald/t_abc (Add merge queue)",
    );
    expect(formatMergeCommitMessage("herald/t_sec", `Fix ${SECRET}`, [SECRET])).toBe(
      "merge: herald/t_sec (Fix [REDACTED])",
    );
    const longTitle = "A".repeat(120);
    const formatted = formatMergeCommitMessage("herald/t_long", longTitle, []);
    expect(formatted.startsWith("merge: herald/t_long (")).toBe(true);
    expect(formatted.endsWith("…)")).toBe(true);
    expect(formatted.length).toBeLessThan(110);
  });

  test("RepoMergeQueue serializes same canonical repo (including symlinks) and allows distinct repos in parallel", async () => {
    const { root, repoPath } = setupTempRepo();
    const symlinkPath = join(root, "repo-link");
    symlinkSync(repoPath, symlinkPath);
    expect(canonicalRepoKey(symlinkPath)).toBe(canonicalRepoKey(repoPath));

    const otherRoot = setupTempRepo();
    const queue = new RepoMergeQueue();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = queue.run(repoPath, async () => {
      order.push("a1-start");
      await firstGate;
      order.push("a1-end");
      return "r1";
    });
    const p2 = queue.run(symlinkPath, async () => {
      order.push("a2-start");
      order.push("a2-end");
      return "r2";
    });
    const pOther = queue.run(otherRoot.repoPath, async () => {
      order.push("b1-run");
      return "rb";
    });

    // Different repo finishes immediately while first repo is still held.
    expect(await pOther).toBe("rb");
    expect(order).toEqual(["a1-start", "b1-run"]);
    expect(queue.pendingCount(repoPath)).toBe(2);

    releaseFirst();
    expect(await Promise.all([p1, p2])).toEqual(["r1", "r2"]);
    expect(order).toEqual(["a1-start", "b1-run", "a1-end", "a2-start", "a2-end"]);
    expect(queue.pendingCount(repoPath)).toBe(0);
  });

  test("RepoMergeQueue releases lock when a queued task throws", async () => {
    const { repoPath } = setupTempRepo();
    const queue = new RepoMergeQueue();

    const failing = queue.run(repoPath, async () => {
      throw new Error("boom");
    });
    const next = queue.run(repoPath, async () => "recovered");

    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("recovered");
    expect(queue.pendingCount(repoPath)).toBe(0);
  });

  test("buildIntegratorPrompt names task metadata, branch, target defaultBranch, and conflicted files", () => {
    const db = openDatabase(":memory:");
    try {
      const task = createTask(db, {
        title: "Merge feature",
        body: "Keep both endpoints.",
        projectSlug: "sample",
        workflow: "single-pass",
      });
      const prompt = buildIntegratorPrompt({
        task,
        branchName: `herald/${task.id}`,
        defaultBranch: "main",
        worktreePath: "/tmp/wt",
        conflictedFiles: ["src/a.ts", "src/b.ts"],
      });
      expect(prompt).toContain(task.id);
      expect(prompt).toContain("Merge feature");
      expect(prompt).toContain("Keep both endpoints.");
      expect(prompt).toContain("- src/a.ts");
      expect(prompt).toContain("- src/b.ts");
      expect(prompt).toContain("git merge main");
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (a) Clean single-pass merge + worktree & branch cleanup
// ---------------------------------------------------------------------------

describe("single-pass auto-integrator", () => {
  test("clean single-pass merge lands with --no-ff, removes worktree & branch, emits branch_merged and activity", async () => {
    const { repoPath } = setupTempRepo();
    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      const task = createTask(
        db,
        {
          title: "Add hello module",
          body: "Create hello.txt with greeting.",
          projectSlug: "sample",
          workflow: "single-pass",
        },
        1000,
      );

      let integratorCreated = false;
      const activities: TaskActivityEvent[] = [];
      const notices: string[] = [];
      const runner = new ScriptedRunner(({ cwd }) => {
        commitFile(cwd, "hello.txt", "hello world\n", "feat: add hello module");
        return "Added hello.txt and verified tests.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [SECRET],
          runner,
          approvals: new ApprovalBroker(db, [SECRET]),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          integratorRunnerFactory: () => {
            integratorCreated = true;
            return new ScriptedRunner(() => "should not run");
          },
          notify: (text) => notices.push(text),
          onActivity: (ev) => activities.push(ev),
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(outcome.kind).toBe("done");
      expect(integratorCreated).toBe(false);

      // Verify clean --no-ff merge commit on main with expected subject.
      const headSha = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();
      const parents = gitSync(repoPath, ["rev-list", "--parents", "-n", "1", "main"]).stdout.trim().split(" ");
      expect(parents.length).toBe(3); // commit + 2 parents => --no-ff merge commit
      const subject = gitSync(repoPath, ["log", "-1", "--pretty=%s", "main"]).stdout.trim();
      expect(subject).toBe(`merge: herald/${task.id} (Add hello module)`);
      expect(readFileSync(join(repoPath, "hello.txt"), "utf8")).toBe("hello world\n");
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");

      // Worktree removed and branch deleted.
      const worktreePath = join(repoPath, ".worktrees", task.id);
      expect(existsSync(worktreePath)).toBe(false);
      expect(gitSync(repoPath, ["worktree", "list", "--porcelain"]).stdout).not.toContain(task.id);
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/herald/${task.id}`]).exitCode).not.toBe(0);

      // Task record carries merged SHA in resultSummary, preserved diff snapshot, and worktreePrunedAt.
      const saved = getTask(db, task.id)!;
      expect(saved.status).toBe("done");
      expect(saved.resultSummary).toContain(headSha);
      expect(saved.finalDiff).toContain("+hello world");
      expect(saved.worktreePrunedAt).not.toBeNull();

      // Done notice includes short merged SHA.
      expect(notices.some((n) => n.includes(`merged: main@${headSha.slice(0, 7)}`))).toBe(true);

      // `branch_merged` event emitted with merge commit SHA.
      const mergedEvent = listTaskEvents(db, task.id).find((e) => e.kind === "branch_merged");
      expect(mergedEvent).toBeDefined();
      expect(mergedEvent!.payload.mergeCommit).toBe(headSha);
      expect(mergedEvent!.payload.defaultBranch).toBe("main");
      expect(mergedEvent!.payload.resolvedConflicts).toBe(false);

      // Live task_activity includes finalizer phase.
      expect(activities.some((a) => a.phase === "finalizer")).toBe(true);
      expect(activities.some((a) => a.phase === "integrator")).toBe(false);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  // ---------------------------------------------------------------------------
  // (b) Two concurrent tasks serialized cleanly via the repo lock without races
  // ---------------------------------------------------------------------------

  test("two concurrent single-pass tasks serialize cleanly via RepoMergeQueue without races", async () => {
    const { repoPath } = setupTempRepo();
    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      const t1 = createTask(
        db,
        { title: "Add alpha file", body: "", projectSlug: "sample", workflow: "single-pass" },
        1000,
      );
      const t2 = createTask(
        db,
        { title: "Add beta file", body: "", projectSlug: "sample", workflow: "single-pass" },
        1001,
      );

      // Run both concurrently via KanbanDispatcher with maxInProgress: 2.
      const finished: string[] = [];
      const dispatcher = new KanbanDispatcher(
        {
          db,
          config,
          secrets: [SECRET],
          pollIntervalMs: 25,
          pipeline: async (task, opts) => {
            const runner = new ScriptedRunner(async ({ cwd }) => {
              // Small staggered delay so both workers are active concurrently.
              await new Promise((r) => setTimeout(r, task.id === t1.id ? 40 : 20));
              const filename = task.id === t1.id ? "alpha.txt" : "beta.txt";
              commitFile(cwd, filename, `${filename}-ok\n`, `feat: add ${filename}`);
              return `Created ${filename}`;
            });
            return await runTaskPipeline(
              {
                db,
                config,
                secrets: [SECRET],
                runner,
                approvals: dispatcher.approvals,
                project: config.projects[0]!,
                homeDir,
                mergeQueue,
                onActivity: (ev) => dispatcher.recordActivity(ev),
                timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
              },
              task,
              opts,
            );
          },
        },
        { maxInProgress: 2 },
      );

      const allDone = new Promise<void>((resolve) => {
        dispatcher.onEvent = (ev) => {
          if (ev.type === "task_finished") {
            finished.push(ev.task.id);
            if (finished.length === 2) resolve();
          }
        };
      });

      await dispatcher.start();
      await allDone;
      await dispatcher.stop();

      expect(getTask(db, t1.id)!.status).toBe("done");
      expect(getTask(db, t2.id)!.status).toBe("done");

      // Both files landed cleanly on main, main is spotless, both worktrees & branches gone.
      expect(readFileSync(join(repoPath, "alpha.txt"), "utf8")).toBe("alpha.txt-ok\n");
      expect(readFileSync(join(repoPath, "beta.txt"), "utf8")).toBe("beta.txt-ok\n");
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(existsSync(join(repoPath, ".worktrees", t1.id))).toBe(false);
      expect(existsSync(join(repoPath, ".worktrees", t2.id))).toBe(false);
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/herald/${t1.id}`]).exitCode).not.toBe(0);
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/herald/${t2.id}`]).exitCode).not.toBe(0);

      // Distinct merge commit SHAs recorded for each task.
      const m1 = listTaskEvents(db, t1.id).find((e) => e.kind === "branch_merged");
      const m2 = listTaskEvents(db, t2.id).find((e) => e.kind === "branch_merged");
      expect(m1).toBeDefined();
      expect(m2).toBeDefined();
      expect(m1!.payload.mergeCommit).not.toBe(m2!.payload.mergeCommit);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  // ---------------------------------------------------------------------------
  // (c) Dirty main checkout / wrong branch safely skipped (merge_skipped)
  // ---------------------------------------------------------------------------

  test("dirty main checkout emits merge_skipped without mutating main and leaves branch intact", async () => {
    const { repoPath } = setupTempRepo();
    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      const task = createTask(
        db,
        { title: "Add feature while main dirty", body: "", projectSlug: "sample", workflow: "single-pass" },
        1000,
      );
      const initialMainHead = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();

      // Leave uncommitted local work on main BEFORE task finishes.
      writeFileSync(join(repoPath, "README.md"), "# local uncommitted edit\n");
      writeFileSync(join(repoPath, "scratch.tmp"), "do not lose me\n");

      const runner = new ScriptedRunner(({ cwd }) => {
        commitFile(cwd, "feature.txt", "feature\n", "feat: add feature");
        return "Committed feature.txt.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [SECRET],
          runner,
          approvals: new ApprovalBroker(db, [SECRET]),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(outcome.kind).toBe("done");
      // Main checkout completely untouched — zero data loss.
      expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(initialMainHead);
      expect(readFileSync(join(repoPath, "README.md"), "utf8")).toBe("# local uncommitted edit\n");
      expect(readFileSync(join(repoPath, "scratch.tmp"), "utf8")).toBe("do not lose me\n");
      expect(existsSync(join(repoPath, "feature.txt"))).toBe(false);

      // Committed task branch & worktree remain intact for later manual/auto landing.
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/herald/${task.id}`]).exitCode).toBe(0);
      expect(existsSync(join(repoPath, ".worktrees", task.id))).toBe(true);

      // `merge_skipped` event emitted with clear reason.
      const events = listTaskEvents(db, task.id);
      const skipEvent = events.find((e) => e.kind === "merge_skipped");
      expect(skipEvent).toBeDefined();
      expect(skipEvent!.payload.reason).toBe("main_dirty");
      expect(events.some((e) => e.kind === "branch_merged")).toBe(false);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  test("main checkout on a different branch emits merge_skipped and does not switch branches", async () => {
    const { repoPath } = setupTempRepo();
    const db = openDatabase(":memory:");

    try {
      const task = startTask(
        db,
        createTask(db, { title: "Branch work", body: "", projectSlug: "sample", workflow: "single-pass" }, 1000).id,
        undefined,
        1000,
      );
      const wt = await ensureTaskWorktree({
        taskId: task.id,
        project: { slug: "sample", paths: [repoPath], defaultBranch: "main" },
        fetch: false,
      });
      commitFile(wt.worktreePath, "side.txt", "side\n", "feat: side file");

      // Switch main checkout to another branch.
      expectOk(gitSync(repoPath, ["checkout", "-b", "user-wip"]), "checkout -b user-wip");

      const result = await integrateSinglePassBranch({
        db,
        task,
        repoPath,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        defaultBranch: "main",
        baseCommit: wt.baseCommit,
        secrets: [],
        mergeQueue: new RepoMergeQueue(),
      });

      expect(result.kind).toBe("skipped");
      if (result.kind === "skipped") {
        expect(result.reason).toBe("main_wrong_branch");
      }
      expect(gitSync(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("user-wip");
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branchName}`]).exitCode).toBe(0);

      const skipEvent = listTaskEvents(db, task.id).find((e) => e.kind === "merge_skipped");
      expect(skipEvent).toBeDefined();
      expect(skipEvent!.payload.reason).toBe("main_wrong_branch");
      expect(skipEvent!.payload.currentBranch).toBe("user-wip");
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  // ---------------------------------------------------------------------------
  // (d) Merge conflict -> abort on main + integrator resolves -> clean landing
  // ---------------------------------------------------------------------------

  test("merge conflict aborts cleanly on main, runs integrator turn in worktree, and lands cleanly", async () => {
    const { repoPath } = setupTempRepo();
    commitFile(repoPath, "shared.txt", "line1\n", "chore: seed shared.txt");

    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      const task = createTask(
        db,
        {
          title: "Update shared config",
          body: "Set feature value on line 1.",
          projectSlug: "sample",
          workflow: "single-pass",
        },
        1000,
      );

      let mainStatusDuringIntegrator = "not-checked";
      let mainMergeHeadDuringIntegrator = -1;
      let integratorPromptSeen = "";
      let integratorRunnerClosed = false;
      const activities: TaskActivityEvent[] = [];

      const workerRunner = new ScriptedRunner(({ cwd }) => {
        // Worker edits shared.txt in its worktree...
        commitFile(cwd, "shared.txt", "line1-from-worker\n", "feat: worker update to shared.txt");
        // ...meanwhile another commit lands on main modifying the exact same line!
        commitFile(repoPath, "shared.txt", "line1-from-main\n", "feat: concurrent main update to shared.txt");
        return "Updated shared.txt on task branch.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [SECRET],
          runner: workerRunner,
          approvals: new ApprovalBroker(db, [SECRET]),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          integratorRunnerFactory: () => {
            const intRunner = new ScriptedRunner(({ cwd, prompt, opts }) => {
              integratorPromptSeen = prompt;
              // Verify main checkout was ALREADY aborted cleanly before integrator ran!
              mainStatusDuringIntegrator = gitSync(repoPath, ["status", "--porcelain"]).stdout.trim();
              mainMergeHeadDuringIntegrator = gitSync(repoPath, [
                "rev-parse",
                "--verify",
                "--quiet",
                "MERGE_HEAD",
              ]).exitCode;

              // Emit a simulated tool call event to verify live integrator activity forwarding.
              opts?.onEvent?.({
                type: "tool_call",
                sessionId: "s_int_1",
                update: "tool_call",
                toolCall: {
                  toolCallId: "tc_int_1",
                  title: "Resolve shared.txt",
                  status: "completed",
                  paths: ["shared.txt"],
                },
              });

              // Verify conflict actually exists in the isolated worktree.
              const conflicted = gitSync(cwd, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim();
              expect(conflicted).toBe("shared.txt");

              // Resolve combining both changes and commit the merge.
              writeFileSync(join(cwd, "shared.txt"), "line1-from-main\nline1-from-worker\n");
              expectOk(gitSync(cwd, ["add", "shared.txt"]), "integrator add");
              expectOk(gitSync(cwd, [...GIT_AUTHOR, "commit", "--no-edit"]), "integrator commit");
              return "Resolved shared.txt combining both changes and verified tests.";
            });
            const origClose = intRunner.close.bind(intRunner);
            intRunner.close = async () => {
              integratorRunnerClosed = true;
              await origClose();
            };
            return intRunner;
          },
          onActivity: (ev) => activities.push(ev),
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(outcome.kind).toBe("done");
      expect(integratorRunnerClosed).toBe(true);
      // Main was spotless during the integrator turn!
      expect(mainStatusDuringIntegrator).toBe("");
      expect(mainMergeHeadDuringIntegrator).not.toBe(0);
      expect(integratorPromptSeen).toContain("- shared.txt");
      expect(integratorPromptSeen).toContain(task.id);

      // Final main content combines both changes, main is clean, worktree & branch cleaned up.
      expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("line1-from-main\nline1-from-worker\n");
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(existsSync(join(repoPath, ".worktrees", task.id))).toBe(false);
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/herald/${task.id}`]).exitCode).not.toBe(0);

      const headSha = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();
      const saved = getTask(db, task.id)!;
      expect(saved.status).toBe("done");
      expect(saved.resultSummary).toContain(headSha);
      expect(saved.resultSummary).toContain("conflicts resolved by integrator");

      const mergedEvent = listTaskEvents(db, task.id).find((e) => e.kind === "branch_merged");
      expect(mergedEvent).toBeDefined();
      expect(mergedEvent!.payload.mergeCommit).toBe(headSha);
      expect(mergedEvent!.payload.resolvedConflicts).toBe(true);

      // Live task_activity emitted both finalizer and integrator phases (including tool_call).
      expect(activities.some((a) => a.phase === "finalizer")).toBe(true);
      expect(activities.some((a) => a.phase === "integrator" && a.kind === "stage")).toBe(true);
      expect(activities.some((a) => a.phase === "integrator" && a.kind === "tool_call")).toBe(true);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  // ---------------------------------------------------------------------------
  // (e) Unresolvable conflict aborts cleanly, leaves main spotless, blocks task
  // ---------------------------------------------------------------------------

  test("unresolvable conflict (integrator leaves conflicts) aborts cleanly, keeps main spotless and branch untouched, blocks task", async () => {
    const { repoPath } = setupTempRepo();
    commitFile(repoPath, "conflict.txt", "original\n", "chore: seed conflict.txt");

    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      const task = createTask(
        db,
        { title: "Conflicting rewrite", body: "Rewrite conflict.txt", projectSlug: "sample", workflow: "single-pass" },
        1000,
      );

      let workerCommitSha = "";
      let mainHeadBeforeMerge = "";
      const workerRunner = new ScriptedRunner(({ cwd }) => {
        workerCommitSha = commitFile(cwd, "conflict.txt", "worker-version\n", "feat: worker rewrite");
        mainHeadBeforeMerge = commitFile(repoPath, "conflict.txt", "main-version\n", "feat: main rewrite");
        return "Rewrote conflict.txt.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [SECRET],
          runner: workerRunner,
          approvals: new ApprovalBroker(db, [SECRET]),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          // Integrator declines to resolve (leaves conflict uncommitted).
          integratorRunnerFactory: () =>
            new ScriptedRunner(() => "Cannot safely resolve: both versions are mutually exclusive."),
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toBe("merge_conflict");

      // Main checkout is 100% spotless and untouched at mainHeadBeforeMerge.
      expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(mainHeadBeforeMerge);
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).exitCode).not.toBe(0);
      expect(readFileSync(join(repoPath, "conflict.txt"), "utf8")).toBe("main-version\n");

      // Task branch & worktree are untouched at workerCommitSha with no half-finished merge.
      const wtPath = join(repoPath, ".worktrees", task.id);
      expect(existsSync(wtPath)).toBe(true);
      expect(gitSync(wtPath, ["rev-parse", "HEAD"]).stdout.trim()).toBe(workerCommitSha);
      expect(gitSync(wtPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(gitSync(wtPath, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).exitCode).not.toBe(0);

      // Task is blocked with a clear conflict summary.
      const saved = getTask(db, task.id)!;
      expect(saved.status).toBe("blocked");
      expect(saved.resultSummary).toContain("conflict.txt");
      expect(saved.resultSummary).toContain(`herald/${task.id}`);
      const blockedEvent = listTaskEvents(db, task.id).find((e) => e.kind === "merge_conflict_blocked");
      expect(blockedEvent).toBeDefined();
      expect(blockedEvent!.payload.conflictedFiles).toEqual(["conflict.txt"]);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  test("integrator turn failure or conflict markers left in file restores branch untouched and blocks task", async () => {
    const { repoPath } = setupTempRepo();
    commitFile(repoPath, "app.ts", "export const x = 0;\n", "chore: seed app.ts");

    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);

    try {
      const task = createTask(
        db,
        { title: "Bad marker resolution", body: "", projectSlug: "sample", workflow: "single-pass" },
        1000,
      );

      let workerCommitSha = "";
      let mainHeadSha = "";
      const workerRunner = new ScriptedRunner(({ cwd }) => {
        workerCommitSha = commitFile(cwd, "app.ts", "export const x = 1;\n", "feat: set x=1");
        mainHeadSha = commitFile(repoPath, "app.ts", "export const x = 2;\n", "feat: set x=2");
        return "Set x=1.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: workerRunner,
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          homeDir,
          mergeQueue: new RepoMergeQueue(),
          // Misbehaving integrator stages and commits literal conflict markers!
          integratorRunnerFactory: () =>
            new ScriptedRunner(({ cwd }) => {
              expectOk(gitSync(cwd, ["add", "app.ts"]), "add with markers");
              expectOk(gitSync(cwd, [...GIT_AUTHOR, "commit", "--no-edit"]), "commit with markers");
              return "Committed resolution.";
            }),
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(outcome.kind).toBe("blocked");
      expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(mainHeadSha);
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");

      // Worktree reset cleanly back to workerCommitSha (no broken marker commit left on branch).
      const wtPath = join(repoPath, ".worktrees", task.id);
      expect(gitSync(wtPath, ["rev-parse", "HEAD"]).stdout.trim()).toBe(workerCommitSha);
      expect(readFileSync(join(wtPath, "app.ts"), "utf8")).toBe("export const x = 1;\n");

      const saved = getTask(db, task.id)!;
      expect(saved.status).toBe("blocked");
      expect(saved.resultSummary).toContain("Conflict markers still present");
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  test("second-attempt conflict after 1 integrator round aborts cleanly on main, restores branch, and blocks", async () => {
    const { repoPath } = setupTempRepo();
    commitFile(repoPath, "shared.txt", "v0\n", "chore: seed shared.txt");

    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);

    try {
      const task = createTask(
        db,
        { title: "Concurrent racing main", body: "", projectSlug: "sample", workflow: "single-pass" },
        1000,
      );

      let workerCommitSha = "";
      let mainHeadM2 = "";
      let integratorCalls = 0;

      const workerRunner = new ScriptedRunner(({ cwd }) => {
        workerCommitSha = commitFile(cwd, "shared.txt", "worker-v1\n", "feat: worker v1");
        commitFile(repoPath, "shared.txt", "main-v1\n", "feat: main v1");
        return "Committed worker v1.";
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: workerRunner,
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          homeDir,
          mergeQueue: new RepoMergeQueue(),
          integratorRunnerFactory: () =>
            new ScriptedRunner(({ cwd }) => {
              integratorCalls++;
              // Integrator cleanly resolves against main-v1...
              writeFileSync(join(cwd, "shared.txt"), "resolved-v1\n");
              expectOk(gitSync(cwd, ["add", "shared.txt"]), "add resolved-v1");
              expectOk(gitSync(cwd, [...GIT_AUTHOR, "commit", "--no-edit"]), "commit resolved-v1");
              // ...and before re-acquiring the lock, main advances AGAIN with a conflicting edit!
              mainHeadM2 = commitFile(repoPath, "shared.txt", "main-v2-conflict\n", "feat: main v2");
              return "Resolved against main-v1.";
            }),
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        task,
      );

      expect(integratorCalls).toBe(1); // strictly 1 round max
      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toBe("merge_conflict");

      // Main is spotless at mainHeadM2.
      expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(mainHeadM2);
      expect(gitSync(repoPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(gitSync(repoPath, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).exitCode).not.toBe(0);
      expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("main-v2-conflict\n");

      // Task branch restored untouched to workerCommitSha.
      const wtPath = join(repoPath, ".worktrees", task.id);
      expect(gitSync(wtPath, ["rev-parse", "HEAD"]).stdout.trim()).toBe(workerCommitSha);
      expect(gitSync(wtPath, ["status", "--porcelain"]).stdout.trim()).toBe("");
      expect(getTask(db, task.id)!.status).toBe("blocked");
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);

  // ---------------------------------------------------------------------------
  // (f) Skip conditions: general, 0-commit, gated mode
  // ---------------------------------------------------------------------------

  test("skips integrator for general tasks, 0-commit single-pass tasks, and gated tasks", async () => {
    const { repoPath } = setupTempRepo();
    const db = openDatabase(":memory:");
    const homeDir = makeHomeDir();
    const config = makeConfig(repoPath);
    const mergeQueue = new RepoMergeQueue();

    try {
      // 1. General task (workspaceKind: "none")
      const generalTask = createTask(
        db,
        { title: "General check", body: "", projectSlug: "general", workflow: "single-pass" },
        1000,
      );
      const genOutcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(() => "Checked status."),
          approvals: new ApprovalBroker(db, []),
          project: { slug: "general", name: "General", paths: [homeDir], defaultBranch: "main", skillsRepo: "read" },
          workspaceKind: "none",
          homeDir,
          mergeQueue,
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        generalTask,
      );
      expect(genOutcome.kind).toBe("done");
      expect(listTaskEvents(db, generalTask.id).some((e) => e.kind === "branch_merged" || e.kind === "merge_skipped")).toBe(false);

      // 2. 0-commit single-pass task
      const zeroTask = createTask(
        db,
        { title: "Report only", body: "", projectSlug: "sample", workflow: "single-pass" },
        1001,
      );
      const zeroOutcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(() => "Investigated and answered without code changes."),
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        zeroTask,
      );
      expect(zeroOutcome.kind).toBe("done");
      expect(listTaskEvents(db, zeroTask.id).some((e) => e.kind === "branch_merged" || e.kind === "merge_skipped")).toBe(false);

      // 3. Gated task with a commit does NOT auto-merge into main
      const gatedTask = createTask(
        db,
        { title: "Gated feature", body: "", projectSlug: "sample", workflow: "gated" },
        1002,
      );
      const mainBeforeGated = gitSync(repoPath, ["rev-parse", "main"]).stdout.trim();
      const gatedOutcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(({ cwd }) => {
            commitFile(cwd, "gated.txt", "gated\n", "feat: gated commit");
            return "Implemented gated feature.";
          }),
          judgeRunner: new ScriptedRunner(() => "Verdict: PASS"),
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          homeDir,
          mergeQueue,
          timeouts: { taskTimeoutMs: TEST_TIMEOUT_MS, approvalTimeoutMs: 5000 },
        },
        gatedTask,
      );
      expect(gatedOutcome.kind).toBe("done");
      expect(gitSync(repoPath, ["rev-parse", "main"]).stdout.trim()).toBe(mainBeforeGated);
      expect(existsSync(join(repoPath, "gated.txt"))).toBe(false);
      expect(listTaskEvents(db, gatedTask.id).some((e) => e.kind === "branch_merged")).toBe(false);
    } finally {
      db.close();
    }
  }, TEST_TIMEOUT_MS);
});
