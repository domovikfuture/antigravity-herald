import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { appConfigSchema, type AppConfig } from "../src/config";
import type {
  AcpTurnResult,
  AgentRunner,
  PromptBlock,
  SendPromptOptions,
  StartSessionOptions,
  StartSessionResult,
} from "../src/acp/runner";
import {
  ApprovalBroker,
  defaultRunFinalizer,
  runTaskPipeline,
  type TaskActivityEvent,
} from "../src/kanban/worker";
import { KanbanDispatcher, type DispatcherEvent } from "../src/kanban/dispatcher";
import {
  attachTaskWorkspace,
  cancelTask,
  createTask,
  getTask,
  startTask,
} from "../src/kanban/state";
import { ensureTaskWorktree, getTaskDiffSnapshot } from "../src/kanban/worktree";
import { HubOrchestrator, type HubEvent } from "../src/hub/orchestrator";
import { startWsServer, type WsServerHandle } from "../src/channels/ws-server";

// ---------------------------------------------------------------------------
// Offline fixtures
// ---------------------------------------------------------------------------

const SECRET = "super-secret-live-token-xyz987";
const GIT_AUTHOR = ["-c", "user.name=Hub Tests", "-c", "user.email=hub-test@example.invalid"];

const tempDirs: string[] = [];
const activeServers: WsServerHandle[] = [];

function gitSync(cwd: string, args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function setupRepo(): { repoPath: string } {
  const root = mkdtempSync(join(tmpdir(), "herald-activity-test-"));
  tempDirs.push(root);
  const originPath = join(root, "origin.git");
  const initOrigin = gitSync(root, ["init", "--bare", "--initial-branch=main", originPath]);
  if (initOrigin.exitCode !== 0) throw new Error(initOrigin.stderr);
  const repoPath = join(root, "repo");
  const clone = gitSync(root, ["clone", originPath, repoPath]);
  if (clone.exitCode !== 0) throw new Error(clone.stderr);
  gitSync(repoPath, ["config", "user.name", "Hub Tests"]);
  gitSync(repoPath, ["config", "user.email", "hub-test@example.invalid"]);
  writeFileSync(join(repoPath, "README.md"), "# demo\n");
  gitSync(repoPath, ["add", "README.md"]);
  gitSync(repoPath, [...GIT_AUTHOR, "commit", "-m", "chore: initial commit"]);
  gitSync(repoPath, ["push", "-u", "origin", "main"]);
  return { repoPath };
}

function makeConfig(repoPath: string, overrides?: Partial<AppConfig["execution"]>): AppConfig {
  return appConfigSchema.parse({
    profile: "activity-test",
    projects: [{ slug: "demo", name: "Demo", paths: [repoPath], defaultBranch: "main" }],
    execution: {
      mode: "gated",
      maxJudgeRounds: 2,
      finalizerCommand: "",
      ...overrides,
    },
  });
}

class ScriptedRunner implements AgentRunner {
  private seq = 0;

  constructor(
    private readonly handler: (
      sessionId: string,
      prompt: string | PromptBlock[],
      opts: SendPromptOptions | undefined,
      turnIndex: number,
    ) => Promise<AcpTurnResult>,
  ) {}

  private turns = 0;

  async startSession(_opts: StartSessionOptions): Promise<StartSessionResult> {
    return {
      sessionId: `sess_${++this.seq}`,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    };
  }

  async loadSession(sessionId: string): Promise<StartSessionResult> {
    return {
      sessionId,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    };
  }

  async sendPrompt(
    sessionId: string,
    prompt: string | PromptBlock[],
    opts?: SendPromptOptions,
  ): Promise<AcpTurnResult> {
    const turn = ++this.turns;
    return this.handler(sessionId, prompt, opts, turn);
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async close(): Promise<void> {}
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await server.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Worker live activity emission
// ---------------------------------------------------------------------------

describe("worker live activity", () => {
  test("emits stage, redacted tool_call, throttled text_delta, and judge verdicts", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath);
    const db = openDatabase(":memory:");
    try {
      const task = createTask(db, {
        title: "Emit live activity",
        body: "test body",
        projectSlug: "demo",
        workflow: "gated",
      });
      const approvals = new ApprovalBroker(db, [SECRET]);
      const depsEvents: TaskActivityEvent[] = [];
      const optsEvents: TaskActivityEvent[] = [];

      const workerRunner = new ScriptedRunner(async (sessionId, _prompt, opts, turn) => {
        opts?.onEvent?.({
          type: "tool_call",
          sessionId,
          update: "tool_call",
          toolCall: {
            toolCallId: `tc_${turn}_${SECRET}`,
            title: `run bun test\nwith token ${SECRET} ${"x".repeat(140)}`,
            status: "running",
            paths: [],
          },
        });
        // Two back-to-back text deltas within 1500ms -> throttled to 1 event.
        opts?.onEvent?.({
          type: "text_delta",
          sessionId,
          text: `Working\non fix with ${SECRET} ${"a".repeat(160)}`,
        });
        opts?.onEvent?.({
          type: "text_delta",
          sessionId,
          text: "second delta within throttle window",
        });
        return { sessionId, stopReason: "end_turn", text: `done round ${turn}`, cancelled: false };
      });

      const judgeRunner = new ScriptedRunner(async (sessionId, _prompt, opts, turn) => {
        opts?.onEvent?.({
          type: "tool_call",
          sessionId,
          update: "tool_call",
          toolCall: {
            toolCallId: `jc_${turn}`,
            title: "git diff --stat",
            status: "completed",
            paths: [],
          },
        });
        if (turn === 1) {
          return {
            sessionId,
            stopReason: "end_turn",
            text: `Verdict: CHANGES_REQUESTED\nMissing check for ${SECRET}\nSecond issue`,
            cancelled: false,
          };
        }
        return {
          sessionId,
          stopReason: "end_turn",
          text: "Verdict: PASS\nLooks good",
          cancelled: false,
        };
      });

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [SECRET],
          runner: workerRunner,
          judgeRunner,
          approvals,
          project: config.projects[0]!,
          pushBranch: async () => ({ stdout: "", stderr: "" }),
          onActivity: (ev) => depsEvents.push(ev),
        },
        task,
        {
          onActivity: (ev) => optsEvents.push(ev),
        },
      );

      expect(outcome.kind).toBe("done");
      expect(optsEvents).toEqual(depsEvents);

      const phases = depsEvents.filter((e) => e.kind === "stage").map((e) => e.phase);
      expect(phases).toContain("worktree");
      expect(phases).toContain("worker");
      expect(phases).toContain("judge");
      expect(phases).toContain("finalizer");
      expect(phases).toContain("done");

      const workerTool = depsEvents.find((e) => e.phase === "worker" && e.kind === "tool_call");
      expect(workerTool).toBeDefined();
      expect(workerTool!.summary.length).toBeLessThanOrEqual(120);
      expect(workerTool!.summary).not.toContain("\n");
      expect(workerTool!.summary).not.toContain(SECRET);
      expect(workerTool!.toolCallId).not.toContain(SECRET);
      expect(workerTool!.toolStatus).toBe("running");

      const judgeTool = depsEvents.find((e) => e.phase === "judge" && e.kind === "tool_call");
      expect(judgeTool).toBeDefined();
      expect(judgeTool!.summary).toBe("git diff --stat");
      expect(judgeTool!.toolStatus).toBe("completed");

      const workerDeltas = depsEvents.filter((e) => e.phase === "worker" && e.kind === "text_delta");
      // One throttled delta per worker turn (2 turns total).
      expect(workerDeltas.length).toBe(2);
      for (const delta of workerDeltas) {
        expect(delta.summary.length).toBeLessThanOrEqual(140);
        expect(delta.summary).not.toContain("\n");
        expect(delta.summary).not.toContain(SECRET);
      }

      const verdicts = depsEvents.filter((e) => e.kind === "judge_verdict").map((e) => e.summary);
      expect(verdicts.length).toBe(2);
      expect(verdicts[0]).toStartWith("Verdict: CHANGES_REQUESTED — ");
      expect(verdicts[0]).not.toContain(SECRET);
      expect(verdicts[1]).toBe("Verdict: PASS");
    } finally {
      db.close();
    }
  });

  test("swallows exceptions thrown by onActivity listeners", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath, { mode: "single-pass" });
    const db = openDatabase(":memory:");
    try {
      const task = createTask(db, {
        title: "Resilient listener",
        body: "",
        projectSlug: "demo",
        workflow: "single-pass",
      });
      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(async (sessionId) => ({
            sessionId,
            stopReason: "end_turn",
            text: "ok",
            cancelled: false,
          })),
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          onActivity: () => {
            throw new Error("boom from deps listener");
          },
        },
        task,
        {
          onActivity: () => {
            throw new Error("boom from opts listener");
          },
        },
      );
      expect(outcome.kind).toBe("done");
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Dispatcher abortTask & bounded activity ring buffer
// ---------------------------------------------------------------------------

describe("dispatcher abortTask and activity ring buffer", () => {
  test("abortTask cancels an inflight worker without overwriting cancelled status", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath);
    const db = openDatabase(":memory:");
    const events: DispatcherEvent[] = [];
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let finishedResolve!: () => void;
    const finishedPromise = new Promise<void>((resolve) => {
      finishedResolve = resolve;
    });

    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [],
      pollIntervalMs: 50,
      pipeline: async (task, { signal }) => {
        startedResolve();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return { kind: "done", summary: task.id };
      },
    });
    dispatcher.onEvent = (ev) => {
      events.push(ev);
      if (ev.type === "task_finished") finishedResolve();
    };

    try {
      const task = createTask(db, {
        title: "Cancel me mid-flight",
        body: "",
        projectSlug: "demo",
        workflow: "gated",
      });
      await dispatcher.start();
      await startedPromise;

      expect(dispatcher.abortTask("nonexistent")).toBe(false);
      cancelTask(db, task.id, "cli");
      expect(dispatcher.abortTask(task.id)).toBe(true);
      await finishedPromise;

      const fresh = getTask(db, task.id);
      expect(fresh?.status).toBe("cancelled");
      const finished = events.find((e) => e.type === "task_finished");
      expect(finished).toBeDefined();
      expect((finished as Extract<DispatcherEvent, { type: "task_finished" }>).outcome).toEqual({
        kind: "stopped",
        reason: "aborted",
      });
      expect(dispatcher.isRunning).toBe(true);
    } finally {
      await dispatcher.stop();
      db.close();
    }
  });

  test("ring buffer enforces max 100 events/task and max 20 tasks", () => {
    const db = openDatabase(":memory:");
    const config = makeConfig("/tmp/unused");
    const emitted: TaskActivityEvent[] = [];
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [],
      pipeline: async () => ({ kind: "done" }),
    });
    dispatcher.onEvent = (ev) => {
      if (ev.type === "task_activity") emitted.push(ev.activity);
    };

    try {
      expect(dispatcher.getActiveTaskSummary("t_0")).toBeNull();
      expect(dispatcher.getTaskActivity("t_0")).toEqual([]);

      for (let i = 0; i < 120; i += 1) {
        dispatcher.recordActivity({
          taskId: "t_0",
          phase: "worker",
          kind: i === 115 ? "tool_call" : "text_delta",
          summary: `ev_${i}`,
          timestamp: 1000 + i,
        });
      }
      const buffered = dispatcher.getTaskActivity("t_0");
      expect(buffered.length).toBe(100);
      expect(buffered[0]!.summary).toBe("ev_20");
      expect(buffered[99]!.summary).toBe("ev_119");
      expect(emitted.length).toBe(120);

      // Shallow copy check
      buffered.pop();
      expect(dispatcher.getTaskActivity("t_0").length).toBe(100);

      expect(dispatcher.getActiveTaskSummary("t_0")).toEqual({
        phase: "worker",
        lastTool: "ev_115",
        lastActivityAt: 1119,
      });

      // Add 20 more tasks (total 21) -> oldest key t_0 is evicted.
      for (let t = 1; t <= 20; t += 1) {
        dispatcher.recordActivity({
          taskId: `t_${t}`,
          phase: "worker",
          kind: "stage",
          summary: `start_${t}`,
          timestamp: 2000 + t,
        });
      }
      expect(dispatcher.getTaskActivity("t_0")).toEqual([]);
      expect(dispatcher.getTaskActivity("t_1").length).toBe(1);
      expect(dispatcher.getTaskActivity("t_20").length).toBe(1);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Worktree diff snapshot
// ---------------------------------------------------------------------------

describe("getTaskDiffSnapshot", () => {
  test("returns real diff, commits, dirty files, and supports truncation", async () => {
    const { repoPath } = setupRepo();
    const wt = await ensureTaskWorktree({
      taskId: "diff-task-1",
      project: { slug: "demo", paths: [repoPath], defaultBranch: "main" },
    });
    writeFileSync(join(wt.worktreePath, "feature.ts"), "export const answer = 42;\n" + "a".repeat(200) + "\n");
    gitSync(wt.worktreePath, ["add", "feature.ts"]);
    gitSync(wt.worktreePath, [...GIT_AUTHOR, "commit", "-m", "feat: add feature"]);
    writeFileSync(join(wt.worktreePath, "dirty.txt"), "uncommitted\n");

    const full = await getTaskDiffSnapshot(wt.worktreePath, "main");
    expect(full.available).toBe(true);
    expect(full.branch).toBe(wt.branchName);
    expect(full.baseBranch).toBe("main");
    expect(full.truncated).toBe(false);
    expect(full.commits.some((c) => c.includes("feat: add feature"))).toBe(true);
    expect(full.dirtyFiles.some((f) => f.includes("dirty.txt"))).toBe(true);
    expect(full.diff).toContain("export const answer = 42;");

    const trunc = await getTaskDiffSnapshot(wt.worktreePath, "main", 40);
    expect(trunc.available).toBe(true);
    expect(trunc.truncated).toBe(true);
    expect(trunc.diff.length).toBe(40);
  });

  test("returns worktree_missing when path does not exist", async () => {
    const missing = await getTaskDiffSnapshot("/tmp/herald-definitely-missing-wt-xyz", "main");
    expect(missing).toEqual({
      available: false,
      reason: "worktree_missing",
      branch: null,
      baseBranch: "main",
      diff: "",
      truncated: false,
      commits: [],
      dirtyFiles: [],
    });
  });

  test("redacts secrets BEFORE truncation (straddling boundary), redacts metadata, and detects missing base branch", async () => {
    const { repoPath } = setupRepo();
    const wt = await ensureTaskWorktree({
      taskId: "diff-redact-1",
      project: { slug: "demo", paths: [repoPath], defaultBranch: "main" },
    });
    const longSecret = "tok_BOUNDARY_SECRET_0123456789_ABCDEFGHIJ";
    // Compute exact offset so the secret straddles a 120-char diff truncation boundary.
    const prefix = "a".repeat(20);
    writeFileSync(join(wt.worktreePath, "leak.txt"), `${prefix}${longSecret}\n${"b".repeat(5000)}\n`);
    gitSync(wt.worktreePath, ["add", "leak.txt"]);
    gitSync(wt.worktreePath, [...GIT_AUTHOR, "commit", "-m", `feat: handle ${longSecret}`]);
    writeFileSync(join(wt.worktreePath, `dirty_${longSecret}.txt`), "x\n");

    const full = await getTaskDiffSnapshot(wt.worktreePath, "main", 10_000, [longSecret]);
    expect(full.available).toBe(true);
    expect(full.diff).not.toContain(longSecret);
    expect(full.diff).toContain("[REDACTED]");
    expect(full.commits.some((c) => c.includes(longSecret))).toBe(false);
    expect(full.commits.some((c) => c.includes("[REDACTED]"))).toBe(true);
    expect(full.dirtyFiles.some((f) => f.includes(longSecret))).toBe(false);
    expect(full.dirtyFiles.some((f) => f.includes("[REDACTED]"))).toBe(true);

    // Find the index where the secret begins in the unredacted diff, then cut right inside it.
    const rawSnap = await getTaskDiffSnapshot(wt.worktreePath, "main", 10_000, []);
    const secretStart = rawSnap.diff.indexOf(longSecret);
    expect(secretStart).toBeGreaterThan(0);
    const cutLimit = secretStart + 10;
    const straddled = await getTaskDiffSnapshot(wt.worktreePath, "main", cutLimit, [longSecret]);
    expect(straddled.available).toBe(true);
    expect(straddled.truncated).toBe(true);
    expect(straddled.diff).not.toContain("tok_BOUNDARY");
    expect(straddled.diff).not.toContain(longSecret);
    expect(straddled.diff.length).toBeLessThanOrEqual(cutLimit);

    // Missing base branch returns base_branch_missing with branch preserved.
    const missingBase = await getTaskDiffSnapshot(wt.worktreePath, "no-such-base-ref", 1000, [longSecret]);
    expect(missingBase).toEqual({
      available: false,
      reason: "base_branch_missing",
      branch: wt.branchName,
      baseBranch: "no-such-base-ref",
      diff: "",
      truncated: false,
      commits: [],
      dirtyFiles: [],
    });
  });

  test("bounded streaming diff stops reading and marks truncated on huge diffs", async () => {
    const { repoPath } = setupRepo();
    const wt = await ensureTaskWorktree({
      taskId: "diff-stream-1",
      project: { slug: "demo", paths: [repoPath], defaultBranch: "main" },
    });
    // ~200 KB diff, well above maxDiffChars(500) + 4096 margin.
    writeFileSync(join(wt.worktreePath, "huge.txt"), "0123456789abcdef\n".repeat(12_000));
    gitSync(wt.worktreePath, ["add", "huge.txt"]);
    gitSync(wt.worktreePath, [...GIT_AUTHOR, "commit", "-m", "feat: huge generated file"]);

    const snap = await getTaskDiffSnapshot(wt.worktreePath, "main", 500, []);
    expect(snap.available).toBe(true);
    expect(snap.truncated).toBe(true);
    expect(snap.diff.length).toBe(500);
  });
});

describe("cancellation guards and finalizer abort", () => {
  test("pre-aborted signal skips worktree, session, push, and finalizer", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath, { finalizerCommand: "echo hi" });
    const db = openDatabase(":memory:");
    try {
      const task = createTask(db, { title: "Pre-aborted", body: "", projectSlug: "demo", workflow: "gated" });
      let sessionStarted = false;
      let pushCalled = false;
      let finalizerCalled = false;
      const controller = new AbortController();
      controller.abort();

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(async () => {
            sessionStarted = true;
            return { sessionId: "s", stopReason: "end_turn", text: "ok", cancelled: false };
          }),
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          pushBranch: async () => {
            pushCalled = true;
            return { stdout: "", stderr: "" };
          },
          runFinalizer: async () => {
            finalizerCalled = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        task,
        { signal: controller.signal },
      );

      expect(outcome).toEqual({ kind: "stopped", reason: "cancelled" });
      expect(sessionStarted).toBe(false);
      expect(pushCalled).toBe(false);
      expect(finalizerCalled).toBe(false);
    } finally {
      db.close();
    }
  });

  test("cancelled task after judge PASS skips push and finalizer", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath, { finalizerCommand: "echo hi" });
    const db = openDatabase(":memory:");
    try {
      const task = createTask(db, { title: "Cancel before push", body: "", projectSlug: "demo", workflow: "gated" });
      let pushCalled = false;
      let finalizerCalled = false;

      const outcome = await runTaskPipeline(
        {
          db,
          config,
          secrets: [],
          runner: new ScriptedRunner(async (sessionId) => ({
            sessionId,
            stopReason: "end_turn",
            text: "worker done",
            cancelled: false,
          })),
          judgeRunner: new ScriptedRunner(async (sessionId) => {
            cancelTask(db, task.id, "cli");
            return { sessionId, stopReason: "end_turn", text: "Verdict: PASS", cancelled: false };
          }),
          approvals: new ApprovalBroker(db, []),
          project: config.projects[0]!,
          pushBranch: async () => {
            pushCalled = true;
            return { stdout: "", stderr: "" };
          },
          runFinalizer: async () => {
            finalizerCalled = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        task,
      );

      expect(outcome).toEqual({ kind: "stopped", reason: "cancelled" });
      expect(pushCalled).toBe(false);
      expect(finalizerCalled).toBe(false);
      expect(getTask(db, task.id)?.status).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  test("defaultRunFinalizer kills spawned process when AbortSignal fires", async () => {
    const { repoPath } = setupRepo();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);
    const startedAt = Date.now();
    try {
      const res = await defaultRunFinalizer(
        "sleep 10",
        {
          taskId: "t_fin",
          branchName: "herald/t_fin",
          repoPath,
          worktreePath: repoPath,
          summary: "ok",
          judgeVerdict: "PASS",
          judgeText: "Verdict: PASS",
        },
        controller.signal,
      );
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(res.exitCode).not.toBe(0);
    } finally {
      clearTimeout(timer);
    }
  });

  test("dispatcher runOne catch block tolerates closed DB during stop()", async () => {
    const { repoPath } = setupRepo();
    const config = makeConfig(repoPath);
    const db = openDatabase(":memory:");
    let rejectPipeline!: (err: Error) => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const finished: DispatcherEvent[] = [];
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [],
      pollIntervalMs: 50,
      pipeline: async () => {
        startedResolve();
        return await new Promise((_resolve, reject) => {
          rejectPipeline = reject;
        });
      },
    });
    dispatcher.onEvent = (ev) => {
      if (ev.type === "task_finished") finished.push(ev);
    };
    createTask(db, { title: "Close DB mid-fail", body: "", projectSlug: "demo", workflow: "gated" });
    await dispatcher.start();
    await started;
    db.close();
    const stopPromise = dispatcher.stop();
    rejectPipeline(new Error("boom after db close"));
    await stopPromise;
    expect(finished.length).toBe(1);
    expect((finished[0] as Extract<DispatcherEvent, { type: "task_finished" }>).outcome).toEqual({
      kind: "stopped",
      reason: "aborted",
    });
  });
});

// ---------------------------------------------------------------------------
// Orchestrator forwarding & WS server routes
// ---------------------------------------------------------------------------

describe("ws-server live activity, diff endpoint, and instant cancel", () => {
  test("forwards task_activity via orchestrator and serves enriched status, detail, diff, and cancel abort", async () => {
    const { repoPath } = setupRepo();
    const wt = await ensureTaskWorktree({
      taskId: "ws-diff-1",
      project: { slug: "demo", paths: [repoPath], defaultBranch: "main" },
    });
    writeFileSync(join(wt.worktreePath, "hello.ts"), "export const hi = true;\n");
    gitSync(wt.worktreePath, ["add", "hello.ts"]);
    gitSync(wt.worktreePath, [...GIT_AUTHOR, "commit", "-m", "feat: add hello"]);

    const db = openDatabase(":memory:");
    const config = makeConfig(repoPath);
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [],
      pipeline: async () => ({ kind: "done" }),
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () =>
        new ScriptedRunner(async (sessionId) => ({
          sessionId,
          stopReason: "end_turn",
          text: "ok",
          cancelled: false,
        })),
      dispatcher,
      cwd: repoPath,
    });
    const forwarded: HubEvent[] = [];
    orch.subscribe((ev) => forwarded.push(ev));

    const abortedIds: string[] = [];
    const token = "ws-activity-token-123";
    const server = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "activity-test",
        version: "0.4.0",
        executionMode: "gated",
        models: { hub: "h", worker: "w", judge: "j" },
        telegramEnabled: false,
        projects: [{ slug: "demo", name: "Demo", defaultBranch: "main" }],
      },
      getTaskActivity: (id) => dispatcher.getTaskActivity(id),
      getActiveTaskSummary: (id) => dispatcher.getActiveTaskSummary(id),
      abortTask: (id) => {
        abortedIds.push(id);
        return true;
      },
    });
    activeServers.push(server);

    const headers = { authorization: `Bearer ${token}` };

    try {
      const activeTask = createTask(db, {
        title: "Active with diff",
        body: "",
        projectSlug: "demo",
        workflow: "gated",
      });
      startTask(db, activeTask.id);
      attachTaskWorkspace(db, activeTask.id, {
        workspacePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommit: wt.baseCommit,
      });

      const noWsTask = createTask(db, {
        title: "No workspace",
        body: "",
        projectSlug: "demo",
        workflow: "gated",
      });

      dispatcher.recordActivity({
        taskId: activeTask.id,
        phase: "worker",
        kind: "tool_call",
        summary: "bun test",
        toolCallId: "tc_1",
        toolStatus: "running",
        timestamp: 1700000100,
      });

      expect(forwarded.some((e) => e.type === "task_activity" && e.activity.taskId === activeTask.id)).toBe(true);

      // GET /api/status includes live phase/lastTool/lastActivityAt
      const statusRes = await fetch(`${server.url}/api/status`, { headers });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        activeTasks: Array<{ id: string; phase?: string; lastTool?: string | null; lastActivityAt?: number }>;
      };
      const activeEntry = statusBody.activeTasks.find((t) => t.id === activeTask.id);
      expect(activeEntry?.phase).toBe("worker");
      expect(activeEntry?.lastTool).toBe("bun test");
      expect(activeEntry?.lastActivityAt).toBe(1700000100);

      // GET /api/tasks/:id includes activity[]
      const detailRes = await fetch(`${server.url}/api/tasks/${activeTask.id}`, { headers });
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as { activity: TaskActivityEvent[] };
      expect(detailBody.activity.length).toBe(1);
      expect(detailBody.activity[0]!.summary).toBe("bun test");

      // GET /api/tasks/:id/diff auth, 404, no_workspace, real diff
      expect((await fetch(`${server.url}/api/tasks/${activeTask.id}/diff`)).status).toBe(401);
      expect((await fetch(`${server.url}/api/tasks/missing-id/diff`, { headers })).status).toBe(404);

      const noWsRes = await fetch(`${server.url}/api/tasks/${noWsTask.id}/diff`, { headers });
      expect(noWsRes.status).toBe(200);
      expect(await noWsRes.json()).toMatchObject({ available: false, reason: "no_workspace" });

      const diffRes = await fetch(`${server.url}/api/tasks/${activeTask.id}/diff`, { headers });
      expect(diffRes.status).toBe(200);
      const diffBody = (await diffRes.json()) as {
        available: boolean;
        diff: string;
        commits: string[];
      };
      expect(diffBody.available).toBe(true);
      expect(diffBody.diff).toContain("export const hi = true;");
      expect(diffBody.commits.some((c) => c.includes("feat: add hello"))).toBe(true);

      // POST /api/tasks/:id/cancel invokes abortTask
      const cancelRes = await fetch(`${server.url}/api/tasks/${activeTask.id}/cancel`, {
        method: "POST",
        headers,
      });
      expect(cancelRes.status).toBe(200);
      expect(abortedIds).toEqual([activeTask.id]);
      expect(getTask(db, activeTask.id)?.status).toBe("cancelled");
    } finally {
      await orch.stop();
      db.close();
    }
  });

  test("I4: getTaskDiffSnapshot does not leak truncated secret prefix at truncation boundary", async () => {
    const { repoPath } = setupRepo();
    gitSync(repoPath, ["checkout", "-b", "feat/big"]);
    const boundarySecret = "BOUNDARY_SECRET_TOKEN_1234567890_ZYXWVUT";
    // Add an earlier secret longer than "[REDACTED]" so redaction shrinks output
    // and shifts the trailing secret across the truncation point.
    const earlierSecret = `EARLY_LONG_SECRET_${"A".repeat(80)}`;
    const maxDiffChars = 200;
    const filler = "x".repeat(maxDiffChars - 40);
    writeFileSync(
      join(repoPath, "big.txt"),
      `${earlierSecret}\n${filler}\n${boundarySecret}\n`,
    );
    gitSync(repoPath, ["add", "big.txt"]);
    gitSync(repoPath, [...GIT_AUTHOR, "commit", "-m", "feat: add big diff"]);

    const snap = await getTaskDiffSnapshot(repoPath, "main", maxDiffChars, [earlierSecret, boundarySecret]);
    expect(snap.available).toBe(true);
    expect(snap.truncated).toBe(true);
    expect(snap.diff).not.toContain(earlierSecret);
    expect(snap.diff).not.toContain(boundarySecret);
    expect(snap.diff).not.toContain("BOUNDARY_SECRET_TOKEN");
  });
});
