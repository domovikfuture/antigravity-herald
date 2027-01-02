import { afterEach, describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../src/db";
import { appConfigSchema, type AppConfig } from "../src/config";
import { PROJECT_MEMORY_TEMPLATE } from "../src/memory";
import { renderWorkerSkillsAppendix } from "../src/skills/render";
import { loadSkillCatalog } from "../src/skills/store";
import {
  AcpError,
  AcpQuotaError,
  AcpTurnError,
  type AcpPermissionRequest,
  type AcpTurnResult,
  type AgentRunner,
  type SendPromptOptions,
  type StartSessionOptions,
  type StartSessionResult,
} from "../src/acp/runner";
import {
  APPROVAL_ROW_POLL_MS,
  ApprovalBroker,
  buildJudgePrompt,
  buildTaskPrompt,
  detectWorkerBlocker,
  extractFinalSummaryExcerpt,
  formatDoneNotice,
  parseJudgeVerdict,
  runTaskPipeline,
  type FinalizerContext,
  type PipelineOutcome,
  type WorkerBlockerKind,
  type WorkerDeps,
} from "../src/kanban/worker";
import { KanbanDispatcher, type DispatcherEvent } from "../src/kanban/dispatcher";
import {
  attachTaskWorkspace,
  blockTask,
  cancelTask,
  completeTask,
  createApprovalRecord,
  createTask,
  failTask,
  getApprovalRecord,
  getTask,
  listTaskEvents,
  markWaitingApproval,
  MAX_JUDGE_TASK_BODY_CHARS,
  MAX_WORKER_TASK_BODY_CHARS,
  resolveApprovalRecord,
  resumeTaskFromApproval,
  retryTask,
  scheduleQuotaRetry,
  setTaskSessionId,
  startTask,
  type TaskRecord,
} from "../src/kanban/state";

// ---------------------------------------------------------------------------
// Offline git fixtures: temp bare origin + clone, all under mkdtemp dirs.
// ---------------------------------------------------------------------------

const SECRET = "super-secret-hub-token-9f2";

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

function setupRepo(): { repoPath: string } {
  const root = mkdtempSync(join(tmpdir(), "herald-worker-test-"));
  roots.push(root);
  const originPath = join(root, "origin.git");
  expectOk(gitSync(root, ["init", "--bare", "--initial-branch=main", originPath]), "init --bare");
  const repoPath = join(root, "repo");
  expectOk(gitSync(root, ["clone", originPath, repoPath]), "clone");
  expectOk(gitSync(repoPath, ["config", "user.name", "Hub Tests"]), "config user.name");
  expectOk(gitSync(repoPath, ["config", "user.email", "hub-test@example.invalid"]), "config user.email");
  commitFile(repoPath, "README.md", "# sample project\n", "chore: initial commit");
  expectOk(gitSync(repoPath, ["push", "-u", "origin", "main"]), "push");
  return { repoPath };
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs: number, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("pollUntil: condition not met in time");
}

// ---------------------------------------------------------------------------
// Load-proof timing. The pipeline arms the task timeout BEFORE it prepares
// the workspace (up to six `git` spawns) and starts the session, so on a
// loaded desktop the worker turn begins seconds after `runTaskPipeline` was
// called (a release check at a load average of 6-7.5 spent ~300 ms per spawn:
// longer than a 250 ms task timeout and than a 2 s poll deadline). No
// assertion in the approvals/timeout runs below depends on that phase being
// quick: every pipeline state is polled with LOAD_BUDGET_MS, a timeout that
// must fire only after the turn began gets the same budget, and the per-test
// timeout is what bounds a timeout or a stop that never comes.
//
// The same latency reaches every other real-pipeline test, which polls
// nothing: each pays the git fixture (7 spawns) and, per run, the workspace
// phase, one diff per judge round and the closing diff. That alone outruns
// bun's default per-test timeout of 5 s, so each of them names its timeout,
// and a run that does not test the timeout gets a task budget its clock
// cannot spend inside the pipeline's own git phases.
// ---------------------------------------------------------------------------

/** Deadline for one polled pipeline state; also the budget a task timeout gets to reach the worker turn. */
const LOAD_BUDGET_MS = 5000;
/** Per-test timeout for the runs that wait out LOAD_BUDGET_MS: reaching the turn + the wait + the closing git phase + slack. */
const TIMING_TEST_TIMEOUT_MS = 20_000;
/**
 * Task timeout of a run that does not test the timeout itself. The clock runs
 * through the pipeline's own git phases; the longest, a two-round gated run,
 * spawns git 24 times (workspace, the worker's commit, two judge diffs, two
 * closing diffs) — four times the six spawns LOAD_BUDGET_MS carries. With the
 * former 5 s that timer fired mid-run at ~0.35 s per spawn and turned `done`
 * and `blocked` runs into `failed` ones.
 */
const PIPELINE_TASK_TIMEOUT_MS = 4 * LOAD_BUDGET_MS;
/**
 * Per-test timeout of a test that awaits real pipeline runs without waiting
 * out a budget: TIMING_TEST_TIMEOUT_MS for each of the three gated runs the
 * slowest test here awaits (49 git spawns with its fixture, ~27 s measured at
 * ~0.35 s per spawn). It only lengthens a failing run.
 */
const PIPELINE_TEST_TIMEOUT_MS = 3 * TIMING_TEST_TIMEOUT_MS;
/**
 * Per-test timeout of the dispatcher tests: the dispatcher runs no git, but
 * the 7 spawns of their fixture take 3-4 s of bun's 5 s default at ~0.35 s
 * per spawn.
 */
const DISPATCHER_TEST_TIMEOUT_MS = 2 * LOAD_BUDGET_MS;

// ---------------------------------------------------------------------------
// Scripted in-memory FakeRunner (offline AgentRunner)
// ---------------------------------------------------------------------------

type Step =
  | { kind: "text"; text: string; before?: () => void }
  | { kind: "permission"; title: string; preview: string; text: string }
  | { kind: "quota" }
  | { kind: "auth" }
  | { kind: "error"; message: string }
  | { kind: "hang" }
  | {
      kind: "custom";
      run: (ctx: { sessionId: string; prompt: string; opts?: SendPromptOptions }) => Promise<AcpTurnResult>;
    };

function startResult(sessionId: string): StartSessionResult {
  return { sessionId, agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: true };
}

function turnResult(sessionId: string, text: string): AcpTurnResult {
  return { sessionId, stopReason: "end_turn", text, cancelled: false };
}

function hangUntilAborted(opts?: SendPromptOptions): Promise<AcpTurnResult> {
  return new Promise((_resolve, reject) => {
    const rejectCancelled = () => reject(new AcpTurnError("Turn cancelled by abort", { cancelled: true }));
    const signal = opts?.signal;
    if (!signal || signal.aborted) {
      rejectCancelled();
      return;
    }
    signal.addEventListener("abort", rejectCancelled, { once: true });
  });
}

class FakeRunner implements AgentRunner {
  readonly startCalls: StartSessionOptions[] = [];
  readonly loadCalls: { sessionId: string; cwd: string; opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] } }[] = [];
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly decisions: ("allow" | "deny")[] = [];
  readonly cancelCalls: string[] = [];
  readonly closedSessions: string[] = [];
  readonly setModelCalls: { sessionId: string; model: string }[] = [];
  private callIndex = 0;
  private sessionCount = 0;
  lastCwd = "";

  constructor(private readonly scripts: Step[][]) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    this.lastCwd = opts.cwd;
    return startResult(`s_${this.sessionCount++}`);
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] },
  ): Promise<StartSessionResult> {
    this.loadCalls.push({ sessionId, cwd, opts });
    this.lastCwd = cwd;
    return startResult(sessionId);
  }

  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    const index = this.callIndex++;
    const script = this.scripts[index] ?? [];
    for (const step of script) {
      if (step.kind === "permission") {
        const handler = opts?.onPermissionRequest;
        if (!handler) throw new AcpTurnError("FakeRunner: no permission handler registered");
        const request: AcpPermissionRequest = {
          sessionId,
          requestId: index,
          toolCallId: `tool_${index}`,
          kind: "tool",
          title: step.title,
          preview: step.preview,
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          reason: "requires approval",
          signal: new AbortController().signal,
        };
        this.decisions.push(await handler(request));
        return turnResult(sessionId, step.text);
      }
      if (step.kind === "text") {
        step.before?.();
        return turnResult(sessionId, step.text);
      }
      if (step.kind === "quota") throw new AcpQuotaError("Quota exhausted: RESOURCE_EXHAUSTED (code 429)");
      if (step.kind === "auth") throw new AcpError("Antigravity authentication required", { code: -32000 });
      if (step.kind === "error") throw new AcpTurnError(step.message);
      if (step.kind === "hang") return hangUntilAborted(opts);
      if (step.kind === "custom") return step.run({ sessionId, prompt, opts });
    }
    return turnResult(sessionId, "ok");
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async setModel(sessionId: string, model: string): Promise<void> {
    this.setModelCalls.push({ sessionId, model });
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  db: Database;
  config: AppConfig;
  repoPath: string;
  runner: FakeRunner;
  judge: FakeRunner;
  broker: ApprovalBroker;
  pushCalls: { worktreePath: string; branchName: string }[];
  finalizerCalls: { command: string; ctx: FinalizerContext }[];
  deps: WorkerDeps;
  /** The hub home wired into deps.homeDir (skill tiers load from here). */
  skillsHome: string;
}

function makeConfig(
  repoPath: string,
  overrides: {
    mode?: "gated" | "single-pass";
    maxJudgeRounds?: number;
    finalizerCommand?: string;
    workerInactivityTimeoutSec?: number;
  } = {},
): AppConfig {
  return appConfigSchema.parse({
    profile: "test",
    projects: [{ slug: "sample", name: "Sample", paths: [repoPath], defaultBranch: "main" }],
    ...(overrides.workerInactivityTimeoutSec !== undefined
      ? { runtime: { workerInactivityTimeoutSec: overrides.workerInactivityTimeoutSec } }
      : {}),
    execution: {
      mode: overrides.mode ?? "gated",
      maxJudgeRounds: overrides.maxJudgeRounds ?? 2,
      finalizerCommand: overrides.finalizerCommand ?? "",
    },
  });
}

function makeHarness(opts: {
  mode?: "gated" | "single-pass";
  maxJudgeRounds?: number;
  finalizerCommand?: string;
  workerInactivityTimeoutSec?: number;
  workerScripts: Step[][];
  judgeScripts?: Step[][];
  taskTimeoutMs?: number;
  approvalTimeoutMs?: number;
  workerInactivityTimeoutMs?: number;
  now?: () => number;
  /** Empty temp hub home for the skill tiers; a fresh one is created when omitted. */
  skillsHome?: string;
}): Harness {
  const { repoPath } = setupRepo();
  const db = openDatabase(":memory:");
  const config = makeConfig(repoPath, {
    mode: opts.mode,
    maxJudgeRounds: opts.maxJudgeRounds,
    finalizerCommand: opts.finalizerCommand,
    workerInactivityTimeoutSec: opts.workerInactivityTimeoutSec,
  });
  const skillsHome = opts.skillsHome ?? mkdtempSync(join(tmpdir(), "herald-worker-skills-"));
  roots.push(skillsHome);
  const runner = new FakeRunner(opts.workerScripts);
  const judge = new FakeRunner(opts.judgeScripts ?? []);
  const broker = new ApprovalBroker(db, [SECRET]);
  const pushCalls: { worktreePath: string; branchName: string }[] = [];
  const finalizerCalls: { command: string; ctx: FinalizerContext }[] = [];
  const deps: WorkerDeps = {
    db,
    config,
    secrets: [SECRET],
    runner,
    judgeRunner: judge,
    approvals: broker,
    project: config.projects[0]!,
    homeDir: skillsHome,
    pushBranch: async (worktreePath, branchName) => {
      pushCalls.push({ worktreePath, branchName });
      return { stdout: "pushed", stderr: "" };
    },
    runFinalizer: async (command, ctx) => {
      finalizerCalls.push({ command, ctx });
      return { exitCode: 0, stdout: "PR created", stderr: "" };
    },
    runRepoChecks: async () => [{ command: "bun test", exitCode: 0, output: "42 pass" }],
    now: opts.now,
    timeouts: {
      taskTimeoutMs: opts.taskTimeoutMs ?? PIPELINE_TASK_TIMEOUT_MS,
      approvalTimeoutMs: opts.approvalTimeoutMs ?? 5000,
      ...(opts.workerInactivityTimeoutMs !== undefined
        ? { workerInactivityTimeoutMs: opts.workerInactivityTimeoutMs }
        : {}),
    },
  };
  return { db, config, repoPath, runner, judge, broker, pushCalls, finalizerCalls, deps, skillsHome };
}

function makeTask(db: Database, workflow: "gated" | "single-pass"): TaskRecord {
  return createTask(
    db,
    { title: "Implement the sample feature", body: "Add a feature file to the repo.", projectSlug: "sample", workflow },
    1000,
  );
}

// ---------------------------------------------------------------------------
// parseJudgeVerdict
// ---------------------------------------------------------------------------

describe("parseJudgeVerdict", () => {
  test("parses PASS", () => {
    expect(parseJudgeVerdict("Verdict: PASS")).toEqual({ verdict: "PASS", issues: "" });
  });

  test("parses CHANGES_REQUESTED case-insensitively and keeps the issues", () => {
    const parsed = parseJudgeVerdict("verdict: changes_requested\n- fix the loop\n- add tests");
    expect(parsed.verdict).toBe("CHANGES_REQUESTED");
    expect(parsed.issues).toContain("fix the loop");
    expect(parsed.issues).toContain("add tests");
    expect(parsed.issues).not.toMatch(/verdict/i);
  });

  test("tolerates markdown bold verdicts", () => {
    expect(parseJudgeVerdict("**Verdict:** PASS\nAll good.").verdict).toBe("PASS");
    expect(parseJudgeVerdict("**Verdict**: CHANGES_REQUESTED\n- tighten validation").verdict).toBe("CHANGES_REQUESTED");
  });

  test("missing verdict means CHANGES_REQUESTED with a fixed issues text", () => {
    const parsed = parseJudgeVerdict("Looks great overall, ship it.");
    expect(parsed.verdict).toBe("CHANGES_REQUESTED");
    expect(parsed.issues).toBe("Judge returned no verdict");
  });
});

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

describe("prompt builders", () => {
  test("buildTaskPrompt embeds task and custom workflow text, with built-in rules as fallback", () => {
    const db = openDatabase(":memory:");
    const task = makeTask(db, "gated");
    const config = makeConfig("/tmp/does-not-exist", { mode: "gated" });
    const custom = buildTaskPrompt(task, config.projects[0]!, "gated", "Team workflow rules here.");
    expect(custom).toContain(task.title);
    expect(custom).toContain(task.id);
    expect(custom).toContain("Team workflow rules here.");

    const fallback = buildTaskPrompt(task, config.projects[0]!, "gated");
    expect(fallback).toContain("--no-verify");
    expect(fallback).toContain("herald task block");
    expect(fallback).toContain("never force-push");
    expect(fallback).toContain("underlying root cause");
    expect(fallback).toContain("inspect your full");
    db.close();
  });

  test("buildJudgePrompt includes the strict review checklist and verdict instructions", () => {
    const db = openDatabase(":memory:");
    const task = makeTask(db, "gated");
    const prompt = buildJudgePrompt({
      task,
      diff: "diff --git a/src/a.ts b/src/a.ts\n+export const x = 1;\n",
      commits: ["abc1234 fix: sample"],
      dirtyFiles: [],
      repoChecks: [{ command: "bun test", exitCode: 0, output: "1 pass" }],
      workerText: "done",
    });
    expect(prompt).toContain("Root cause:");
    expect(prompt).toContain("Tests:");
    expect(prompt).toContain("Diff hygiene:");
    expect(prompt).toContain("User surface & docs:");
    expect(prompt).toContain("Security:");
    expect(prompt).toContain("Verdict: PASS");
    expect(prompt).toContain("Verdict: CHANGES_REQUESTED");
    db.close();
  });

  test("buildTaskPrompt and buildJudgePrompt preserve a 10 KB SQL DDL retry feedback intact", () => {
    const db = openDatabase(":memory:");
    const originalBody = `Initial requirements:\n${"a".repeat(2_000)}`;
    const baseTask = createTask(db, {
      title: "Migrate schema",
      body: originalBody,
      projectSlug: "repo",
      workflow: "gated",
    });
    failTask(db, baseTask.id, "schema missing");

    const ddl = [
      "-- Full migration DDL",
      ...Array.from({ length: 40 }, (_, idx) => {
        const n = String(idx).padStart(2, "0");
        return `CREATE TABLE ddl_item_${n} (\n  id BIGSERIAL PRIMARY KEY,\n  tenant_id UUID NOT NULL,\n  label TEXT NOT NULL DEFAULT 'sentinel_${n}',\n  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n);\nCREATE INDEX idx_ddl_item_${n}_tenant ON ddl_item_${n}(tenant_id);`;
      }),
      "-- END_OF_DDL_SENTINEL",
    ].join("\n\n");
    expect(ddl.length).toBeGreaterThan(8_000);

    const retried = retryTask(db, baseTask.id, "cli", undefined, ddl);
    const config = makeConfig("/tmp/does-not-exist", { mode: "gated" });

    const workerPrompt = buildTaskPrompt(retried, config.projects[0]!, "gated");
    expect(workerPrompt).toContain(ddl);
    expect(workerPrompt).toContain("CREATE TABLE ddl_item_00");
    expect(workerPrompt).toContain("CREATE TABLE ddl_item_16");
    expect(workerPrompt).toContain("-- END_OF_DDL_SENTINEL");
    expect(workerPrompt).not.toContain("[truncated");

    const judgePrompt = buildJudgePrompt({
      task: retried,
      diff: "diff --git a/schema.sql b/schema.sql\n+-- ok\n",
      commits: ["abc1234 feat: schema"],
      dirtyFiles: [],
      repoChecks: [],
      workerText: "done",
    });
    expect(judgePrompt).toContain(ddl);
    expect(judgePrompt).toContain("-- END_OF_DDL_SENTINEL");
    expect(judgePrompt).not.toContain("[truncated");
    db.close();
  });

  test("buildTaskPrompt and buildJudgePrompt emit an explicit marker when body exceeds limit", () => {
    const db = openDatabase(":memory:");
    const hugeBody = "H".repeat(MAX_WORKER_TASK_BODY_CHARS + 500);
    const task = createTask(db, {
      title: "Huge body",
      body: hugeBody,
      projectSlug: "repo",
      workflow: "gated",
    });
    const config = makeConfig("/tmp/does-not-exist", { mode: "gated" });

    const workerPrompt = buildTaskPrompt(task, config.projects[0]!, "gated");
    expect(workerPrompt).toContain("… [truncated 500 chars]");

    const judgePrompt = buildJudgePrompt({
      task,
      diff: "",
      commits: [],
      dirtyFiles: [],
      repoChecks: [],
      workerText: "done",
    });
    const expectedDropped = hugeBody.length - MAX_JUDGE_TASK_BODY_CHARS;
    expect(judgePrompt).toContain(`… [truncated ${expectedDropped} chars]`);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Worker skills appendix (Task 14 part A, spec §6.3, §7.2)
// ---------------------------------------------------------------------------

/** Writes a valid profile-tier skill into a temp hub home. */
function writeHomeSkill(homeDir: string, name: string, description: string): void {
  const dir = join(homeDir, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${description}`, "---", "", "Step one.", "Step two.", ""].join("\n"),
  );
}

/** Recovers the exact workflow text the pipeline used from the task prompt. */
function workflowTextFromPrompt(prompt: string): string {
  const marker = "Workflow instructions:\n";
  const start = prompt.indexOf(marker) + marker.length;
  return prompt.slice(start, -1); // buildTaskPrompt ends `${...}\n`
}

describe("worker session skills appendix", () => {
  const HELLO = "Use when saying hello politely.";

  test("a profile skill is appended to the workflow text for a fresh session", async () => {
    const h = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "text", text: "did it" }]] });
    writeHomeSkill(h.skillsHome, "hello", HELLO);
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");

    const append = h.runner.startCalls[0]!.systemPromptAppend!;
    const workflowText = workflowTextFromPrompt(h.runner.prompts[0]!.prompt);
    const worktreePath = join(h.repoPath, ".worktrees", task.id);
    const expectedAppendix = renderWorkerSkillsAppendix(
      loadSkillCatalog({ homeDir: h.skillsHome, config: h.config, project: h.deps.project, repoPath: worktreePath }),
      { cliBinPath: "herald", maxChars: h.config.skills.maxIndexChars, skillsRepo: h.deps.project.skillsRepo },
    );
    expect(append).toBe(`${workflowText}\n\n${expectedAppendix}`);
    expect(append).toContain("Skills:");
    expect(append).toContain(`- hello — ${HELLO}`);
    expect(append).toContain("Before starting, load every skill whose description matches the task: herald skill show <name>.");
    // The session cwd is the worktree, not the hub home.
    expect(h.runner.startCalls[0]!.cwd).toBe(worktreePath);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("an empty skills home keeps the workflow text byte-for-byte (fresh and resumed sessions)", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "text", text: "fresh" }], [{ kind: "text", text: "resumed" }]],
    });
    const fresh = makeTask(h.db, "single-pass");
    const resumed = makeTask(h.db, "single-pass");
    startTask(h.db, resumed.id, { acpSessionId: "resume-session" }, 1000);

    expect((await runTaskPipeline(h.deps, fresh)).kind).toBe("done");
    expect((await runTaskPipeline(h.deps, resumed)).kind).toBe("done");

    // Fresh task -> startSession; resumed task -> loadSession. Both must keep
    // the bare workflow text (no skills in the empty temp home).
    expect(h.runner.startCalls).toHaveLength(1);
    expect(h.runner.loadCalls).toHaveLength(1);
    const freshAppend = h.runner.startCalls[0]!.systemPromptAppend!;
    const resumedAppend = h.runner.loadCalls[0]!.opts!.systemPromptAppend!;
    const freshWorkflowText = workflowTextFromPrompt(h.runner.prompts[0]!.prompt);
    const resumedWorkflowText = workflowTextFromPrompt(h.runner.prompts[1]!.prompt);
    expect(freshAppend).toBe(freshWorkflowText);
    expect(resumedAppend).toBe(resumedWorkflowText);
    expect(freshAppend).not.toContain("Skills:");
    expect(resumedAppend).not.toContain("Skills:");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("skills.enabled false keeps the workflow text even with a skill present", async () => {
    const h = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "text", text: "done" }]] });
    writeHomeSkill(h.skillsHome, "hello", HELLO);
    const disabledConfig = appConfigSchema.parse({ ...h.config, skills: { enabled: false } });
    h.deps = { ...h.deps, config: disabledConfig };
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");
    expect(h.runner.startCalls[0]!.systemPromptAppend).toBe(workflowTextFromPrompt(h.runner.prompts[0]!.prompt));
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("skillsRepo write adds the repo-skill paragraph; read does not", async () => {
    const withWrite = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "text", text: "did it" }]] });
    writeHomeSkill(withWrite.skillsHome, "hello", HELLO);
    withWrite.deps = { ...withWrite.deps, project: { ...withWrite.deps.project, skillsRepo: "write" } };
    const taskWrite = makeTask(withWrite.db, "single-pass");
    expect((await runTaskPipeline(withWrite.deps, taskWrite)).kind).toBe("done");
    const writeAppend = withWrite.runner.startCalls[0]!.systemPromptAppend!;
    expect(writeAppend).toContain("`.agents/skills/<name>/SKILL.md`");
    expect(writeAppend).toContain("commit it with the task.");

    const withRead = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "text", text: "did it" }]] });
    writeHomeSkill(withRead.skillsHome, "hello", HELLO);
    const taskRead = makeTask(withRead.db, "single-pass");
    expect((await runTaskPipeline(withRead.deps, taskRead)).kind).toBe("done");
    const readAppend = withRead.runner.startCalls[0]!.systemPromptAppend!;
    expect(readAppend).toContain("- hello —");
    expect(readAppend).not.toContain(".agents/skills");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("a repo-tier skill in the task workspace appears in the appendix", async () => {
    const h = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "text", text: "did it" }]] });
    // The task reuses the clone itself as its workspace ("dir" kind), so the
    // repo tier can be prepared BEFORE the pipeline starts.
    const workspace = h.repoPath;
    const repoSkillDir = join(workspace, ".agents", "skills", "repo-skill");
    mkdirSync(repoSkillDir, { recursive: true });
    writeFileSync(
      join(repoSkillDir, "SKILL.md"),
      ["---", "name: repo-skill", "description: Use when working inside this repository.", "---", "", "Lesson.", ""].join("\n"),
    );
    const task = makeTask(h.db, "single-pass");
    startTask(h.db, task.id, { workspacePath: workspace, branchName: "main", baseCommit: "HEAD" }, 1000);

    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");

    const append = h.runner.startCalls[0]!.systemPromptAppend!;
    expect(append).toContain("Skills:");
    expect(append).toContain("- repo-skill — Use when working inside this repository.");
    expect(h.runner.startCalls[0]!.cwd).toBe(workspace);
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Project facts appendix (memory-facts spec §3.2): projects/<slug>/memory.md
// reaches the worker and the judge of that project, nothing else changes.
// ---------------------------------------------------------------------------

const FACTS_TEXT = "- Release is `bun release`, never npm";
const FACTS_APPENDIX = `Project facts (sample) — what is true about this repository in every task:\n${FACTS_TEXT}`;

/** Writes a project facts file into the hub home; returns its path. */
function writeProjectFacts(homeDir: string, slug: string, body: string): string {
  const dir = join(homeDir, "projects", slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "memory.md");
  writeFileSync(file, `<!-- facts about ${slug} -->\n${body}\n`);
  return file;
}

describe("worker session project facts appendix", () => {
  const SKILL_LINE = "Use when saying hello politely.";

  /** The skills appendix the pipeline renders for the harness (profile tier only: the worktree has no repo skills). */
  function skillsAppendixOf(h: Harness, worktreePath: string): string {
    return renderWorkerSkillsAppendix(
      loadSkillCatalog({ homeDir: h.skillsHome, config: h.config, project: h.deps.project, repoPath: worktreePath }),
      { cliBinPath: "herald", maxChars: h.config.skills.maxIndexChars, skillsRepo: h.deps.project.skillsRepo },
    );
  }

  test("projects/<slug>/memory.md reaches the worker (fresh and resumed) and the judge of that project, before the skills", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "did it" }], [{ kind: "text", text: "did it again" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }], [{ kind: "text", text: "Verdict: PASS" }]],
    });
    writeProjectFacts(h.skillsHome, "sample", FACTS_TEXT);
    writeHomeSkill(h.skillsHome, "hello", SKILL_LINE);
    const task = makeTask(h.db, "gated");
    const resumed = makeTask(h.db, "gated");
    startTask(h.db, resumed.id, { acpSessionId: "resume-session" }, 1000);

    expect((await runTaskPipeline(h.deps, task)).kind).toBe("done");
    expect((await runTaskPipeline(h.deps, resumed)).kind).toBe("done");

    const workflowText = workflowTextFromPrompt(h.runner.prompts[0]!.prompt);
    const worktreePath = join(h.repoPath, ".worktrees", task.id);
    // Order: workflow → project facts → skills, one blank line between the parts.
    const expected = [workflowText, FACTS_APPENDIX, skillsAppendixOf(h, worktreePath)].join("\n\n");
    expect(h.runner.startCalls[0]!.systemPromptAppend).toBe(expected);
    expect(h.runner.loadCalls[0]!.opts?.systemPromptAppend).toBe(expected);
    // The judge gets the same facts alone (no workflow text, no skills), in each task's worktree.
    expect(h.judge.startCalls.map((call) => call.cwd)).toEqual([worktreePath, join(h.repoPath, ".worktrees", resumed.id)]);
    for (const call of h.judge.startCalls) expect(call.systemPromptAppend).toBe(FACTS_APPENDIX);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("a home without a project facts file keeps the worker and judge prompts byte-identical; the judge session starts with `{ cwd }` only", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "did it" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    writeHomeSkill(h.skillsHome, "hello", SKILL_LINE);
    const task = makeTask(h.db, "gated");
    expect((await runTaskPipeline(h.deps, task)).kind).toBe("done");

    const worktreePath = h.runner.startCalls[0]!.cwd;
    // The two-part prompt of a home without project facts, unchanged.
    expect(h.runner.startCalls[0]!.systemPromptAppend).toBe(
      `${workflowTextFromPrompt(h.runner.prompts[0]!.prompt)}\n\n${skillsAppendixOf(h, worktreePath)}`,
    );
    expect(h.judge.startCalls[0]!).toEqual({ cwd: worktreePath });
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("a comment-only project file (the untouched template) and an unreadable one contribute nothing", async () => {
    for (const kind of ["template", "unreadable"] as const) {
      const h = makeHarness({
        mode: "gated",
        workerScripts: [[{ kind: "text", text: "did it" }]],
        judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
      });
      const file = join(h.skillsHome, "projects", "sample", "memory.md");
      mkdirSync(join(h.skillsHome, "projects", "sample"), { recursive: true });
      if (kind === "template") {
        writeFileSync(file, PROJECT_MEMORY_TEMPLATE);
      } else {
        mkdirSync(file); // a directory with the file's name: exists, cannot be read
      }
      const task = makeTask(h.db, "gated");
      expect((await runTaskPipeline(h.deps, task)).kind).toBe("done");

      expect(h.runner.startCalls[0]!.systemPromptAppend).toBe(workflowTextFromPrompt(h.runner.prompts[0]!.prompt));
      expect(h.judge.startCalls[0]!).toEqual({ cwd: h.runner.startCalls[0]!.cwd });
    }
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("facts of another project never reach the task; a task whose slug is not configured takes the project owning its worktree", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "did it" }], [{ kind: "text", text: "did it" }], [{ kind: "text", text: "did it" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }], [{ kind: "text", text: "Verdict: PASS" }], [{ kind: "text", text: "Verdict: PASS" }]],
    });
    const other = mkdtempSync(join(tmpdir(), "herald-worker-other-"));
    roots.push(other);
    h.deps = {
      ...h.deps,
      config: appConfigSchema.parse({
        ...h.config,
        projects: [...h.config.projects, { slug: "other", name: "Other", paths: [other] }],
      }),
    };
    writeProjectFacts(h.skillsHome, "other", "- Other project's rule");

    // A task of `sample`: only `other` has facts -> nothing is injected.
    const sampleTask = makeTask(h.db, "gated");
    expect((await runTaskPipeline(h.deps, sampleTask)).kind).toBe("done");
    expect(h.runner.startCalls[0]!.systemPromptAppend).toBe(workflowTextFromPrompt(h.runner.prompts[0]!.prompt));

    // A task whose slug is not configured runs in `sample`'s worktree (deps.project.paths[0]):
    // the project owning that path is `sample`, so `other`'s facts stay out.
    const ghost = createTask(h.db, { title: "Ghost", body: "b", projectSlug: "ghost", workflow: "gated" }, 1000);
    expect((await runTaskPipeline(h.deps, ghost)).kind).toBe("done");
    expect(h.runner.startCalls[1]!.systemPromptAppend).toBe(workflowTextFromPrompt(h.runner.prompts[1]!.prompt));

    // With facts for `sample` the same kind of task gets them: the path resolves the project.
    writeProjectFacts(h.skillsHome, "sample", FACTS_TEXT);
    const ghost2 = createTask(h.db, { title: "Ghost 2", body: "b", projectSlug: "ghost", workflow: "gated" }, 1000);
    expect((await runTaskPipeline(h.deps, ghost2)).kind).toBe("done");
    expect(h.runner.startCalls[2]!.systemPromptAppend).toBe(
      `${workflowTextFromPrompt(h.runner.prompts[2]!.prompt)}\n\n${FACTS_APPENDIX}`,
    );
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// runTaskPipeline: gated
// ---------------------------------------------------------------------------

describe("runTaskPipeline (gated)", () => {
  test("happy path: worker -> judge CHANGES_REQUESTED -> worker -> judge PASS -> push + finalizer", async () => {
    let workerRunner: FakeRunner | undefined;
    const commitInWorktree = () => {
      const cwd = workerRunner!.lastCwd;
      commitFile(cwd, "feature.txt", "hello feature\n", "feat: add feature");
    };
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "open_pull_request.sh",
      workerScripts: [
        [{ kind: "text", text: "Round 1 implemented", before: () => commitInWorktree() }],
        [{ kind: "text", text: "Round 2 fixes applied" }],
      ],
      judgeScripts: [
        [
          {
            kind: "permission",
            title: "inspect diff",
            preview: "cat feature.txt",
            text: "Verdict: CHANGES_REQUESTED\n- rename the exported helper",
          },
        ],
        [{ kind: "text", text: "Verdict: PASS" }],
      ],
    });
    workerRunner = h.runner;
    const task = makeTask(h.db, "gated");
    const stages: string[] = [];

    const outcome = await runTaskPipeline(h.deps, task, { onStage: (stage) => stages.push(stage) });

    expect(outcome.kind).toBe("done");
    // Task 16: the final judge text travels on the outcome so the daemon can
    // hand it to the reflector (it is not persisted anywhere else).
    expect(outcome.kind === "done" && outcome.judgeText).toBe("Verdict: PASS");
    const done = getTask(h.db, task.id)!;
    expect(done.status).toBe("done");
    expect(done.resultSummary).toContain("Round 2 fixes applied");
    expect(done.resultSummary).toContain("Commits:");
    expect(done.resultSummary).toContain("feat: add feature");
    expect(done.resultSummary).toContain("Judge: PASS");
    expect(done.resultSummary).toContain("Finalizer output:");
    expect(done.resultSummary).toContain("PR created");

    // Deterministic push: exactly once, with the right worktree + branch.
    expect(h.pushCalls.length).toBe(1);
    expect(h.pushCalls[0]!.worktreePath).toBe(join(h.repoPath, ".worktrees", task.id));
    expect(h.pushCalls[0]!.branchName).toBe(`herald/${task.id}`);

    // Finalizer received the judge verdict and task context.
    expect(h.finalizerCalls.length).toBe(1);
    expect(h.finalizerCalls[0]!.ctx.judgeVerdict).toBe("PASS");
    expect(h.finalizerCalls[0]!.ctx.taskId).toBe(task.id);
    expect(h.finalizerCalls[0]!.ctx.branchName).toBe(`herald/${task.id}`);
    expect(h.finalizerCalls[0]!.ctx.repoPath).toBe(h.repoPath);

    // The judge runner saw the diff, commits, and repo checks in its prompt.
    const judgePrompt = h.judge.prompts[0]!.prompt;
    expect(judgePrompt).toContain("feat: add feature");
    expect(judgePrompt).toContain("+hello feature");
    expect(judgePrompt).toContain("bun test");

    // Judge turns are read-only: every permission request is denied.
    expect(h.judge.decisions).toEqual(["deny"]);
    expect(h.judge.loadCalls.length).toBe(0);
    expect(h.judge.closedSessions.length).toBe(2);

    // The follow-up worker turn contains the blocking issues.
    expect(h.runner.prompts.length).toBe(2);
    expect(h.runner.prompts[1]!.prompt).toContain("rename the exported helper");
    expect(stages).toContain("judge");
    expect(stages).toContain("finalizer");

    const kinds = listTaskEvents(h.db, task.id).map((event) => event.kind);
    expect(kinds).toContain("started");
    expect(kinds).toContain("worktree_ready");
    expect(kinds).toContain("completed");

    // Worker session closed after completion.
    expect(h.runner.closedSessions.length).toBe(1);
    expect(h.runner.cancelCalls.length).toBe(0);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("blocks after maxJudgeRounds without pushing or finalizing, keeping the session", async () => {
    const h = makeHarness({
      mode: "gated",
      maxJudgeRounds: 2,
      workerScripts: [[{ kind: "text", text: "round one" }], [{ kind: "text", text: "round two" }]],
      judgeScripts: [
        [{ kind: "text", text: "Verdict: CHANGES_REQUESTED\n- fix the login validation" }],
        [{ kind: "text", text: "Verdict: CHANGES_REQUESTED\n- still broken, fix the login validation" }],
      ],
    });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("blocked");
    // Task 16: the LAST judge text (blocking issues) rides on the outcome.
    expect(outcome.kind === "blocked" && outcome.judgeText).toBe(
      "Verdict: CHANGES_REQUESTED\n- still broken, fix the login validation",
    );
    const blocked = getTask(h.db, task.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.resultSummary).toContain("fix the login validation");
    expect(blocked.resultSummary).toContain(`⏸ Task ${task.id} (sample) blocked`);
    expect(blocked.resultSummary).toContain("Judge did not pass after 2 round(s)");
    expect(blocked.acpSessionId).not.toBeNull();
    expect(h.pushCalls.length).toBe(0);
    expect(h.finalizerCalls.length).toBe(0);
    expect(listTaskEvents(h.db, task.id).some((event) => event.kind === "completed")).toBe(false);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("masks secrets from commit messages and finalizer output in the persisted summary and events", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "open_pull_request.sh",
      workerScripts: [
        [
          {
            kind: "text",
            text: `implemented with token ${SECRET}`,
            before: () => {
              const cwd = workerRunner!.lastCwd;
              commitFile(cwd, "feature.txt", "hello feature\n", `feat: add feature using ${SECRET}`);
            },
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: `Verdict: PASS\nNon-blocking notes: rotate ${SECRET} before shipping` }]],
    });
    workerRunner = h.runner;
    // The finalizer echoes the configured secret in its stdout; that stdout
    // lands in the summary via completeAsDone's `extra`.
    h.deps.runFinalizer = async (command, ctx) => {
      h.finalizerCalls.push({ command, ctx });
      return { exitCode: 0, stdout: `PR created with credential ${SECRET}`, stderr: "" };
    };
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    const done = getTask(h.db, task.id)!;
    expect(done.status).toBe("done");
    expect(done.resultSummary).not.toContain(SECRET);
    expect(done.resultSummary).toContain("[REDACTED]");
    expect(done.resultSummary).toContain("Commits:");
    expect(done.resultSummary).toContain("Finalizer output:");
    expect(outcome.summary).not.toContain(SECRET);
    // Task 16: the judge text on the outcome is masked too (it reaches the
    // reflector prompt and the daemon log); the finalizer keeps the raw text.
    expect(outcome.kind === "done" && outcome.judgeText).not.toContain(SECRET);
    expect(outcome.kind === "done" && outcome.judgeText).toContain("[REDACTED]");
    expect(h.finalizerCalls[0]!.ctx.judgeText).toContain(SECRET);

    // No task_events payload_json row may leak the secret either.
    const payloads = h.db
      .query<{ payload_json: string; kind: string }, [string]>(
        "SELECT kind, payload_json FROM task_events WHERE task_id = ?",
      )
      .all(task.id);
    expect(payloads.length).toBeGreaterThan(0);
    for (const row of payloads) {
      expect(row.payload_json).not.toContain(SECRET);
    }
    const completed = payloads.find((row) => row.kind === "completed");
    expect(completed?.payload_json).toContain("[REDACTED]");
    expect(h.finalizerCalls.length).toBe(1);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("judge turn ending with quota text schedules a retry instead of blocking", async () => {
    const h = makeHarness({
      mode: "gated",
      maxJudgeRounds: 2,
      workerScripts: [[{ kind: "text", text: "round one implemented" }]],
      judgeScripts: [[{ kind: "text", text: "RESOURCE_EXHAUSTED (code 429)" }]],
    });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("quota_retry");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("ready");
    expect(t.retryAfter).not.toBeNull();
    expect(t.failCount).toBe(0);
    expect(t.resultSummary).toBeNull();
    expect(t.errorText).toBeNull();
    expect(h.pushCalls.length).toBe(0);
    expect(h.finalizerCalls.length).toBe(0);
    const kinds = listTaskEvents(h.db, task.id).map((event) => event.kind);
    expect(kinds).toContain("quota_retry");
    expect(kinds).not.toContain("completed");
    expect(kinds).not.toContain("failed");
    expect(kinds).not.toContain("blocked");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("external stop during the judge turn leaves the task in_progress without failing it", async () => {
    const controller = new AbortController();
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "implemented" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS", before: () => controller.abort() }]],
    });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task, { signal: controller.signal });

    expect(outcome.kind).toBe("stopped");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("in_progress");
    expect(t.errorText).toBeNull();
    expect(t.resultSummary).toBeNull();
    expect(h.pushCalls.length).toBe(0);
    expect(h.finalizerCalls.length).toBe(0);
    const kinds = listTaskEvents(h.db, task.id).map((event) => event.kind);
    expect(kinds).not.toContain("completed");
    expect(kinds).not.toContain("failed");
    expect(kinds).not.toContain("blocked");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("local-only repo without origin remote skips push and completes as done", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Implemented locally",
            before: () => commitFile(workerRunner!.lastCwd, "local.txt", "local only\n", "feat: local commit"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;
    expectOk(gitSync(h.repoPath, ["remote", "remove", "origin"]), "remote remove origin");
    const notices: Array<{ text: string; taskId?: string }> = [];
    h.deps.notify = (text, taskId) => notices.push({ text, taskId });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    const done = getTask(h.db, task.id)!;
    expect(done.status).toBe("done");
    expect(done.resultSummary).toContain("Judge: PASS");
    expect(done.resultSummary).toContain("no origin remote configured — push skipped; branch ready for local merge");
    expect(h.pushCalls).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain(`branch: herald/${task.id}`);
    expect(notices[0]!.text).not.toContain("(pushed)");
    const events = listTaskEvents(h.db, task.id);
    const skipped = events.find((event) => event.kind === "push_skipped");
    expect(skipped?.payload).toEqual({
      reason: "no_origin_remote",
      remote: "origin",
      branch: `herald/${task.id}`,
    });
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("repo with broken origin remote still fails with push_failed", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Implemented with broken origin",
            before: () => commitFile(workerRunner!.lastCwd, "broken.txt", "broken\n", "feat: commit before failed push"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;
    const missingOrigin = join(h.repoPath, "..", "missing-origin.git");
    expectOk(gitSync(h.repoPath, ["remote", "set-url", "origin", missingOrigin]), "remote set-url origin");
    delete h.deps.pushBranch; // exercise real pushBranch against the broken remote
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome).toEqual({ kind: "failed", reason: "push_failed" });
    const failed = getTask(h.db, task.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.errorText).toMatch(/push failed/i);
    expect(listTaskEvents(h.db, task.id).some((event) => event.kind === "push_skipped")).toBe(false);
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// runTaskPipeline: single-pass
// ---------------------------------------------------------------------------

describe("runTaskPipeline (single-pass)", () => {
  test("runs exactly one worker prompt, never the judge, and completes", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "text", text: "implemented and handed off" }]],
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(h.runner.prompts.length).toBe(1);
    expect(h.judge.prompts.length).toBe(0);
    expect(h.pushCalls.length).toBe(0);
    expect(h.finalizerCalls.length).toBe(0);
    const done = getTask(h.db, task.id)!;
    expect(done.status).toBe("done");
    expect(done.resultSummary).toContain("implemented and handed off");
    expect(done.resultSummary).toContain("Commits:");
    expect(h.runner.closedSessions.length).toBe(1);
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

describe("runTaskPipeline error mapping", () => {
  test("quota error schedules a retry without incrementing fail_count", async () => {
    const now = 1_000_000;
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "quota" }]],
      now: () => now,
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("quota_retry");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("ready");
    expect(t.retryAfter).toBe(now + 900);
    expect(t.failCount).toBe(0);
    expect(listTaskEvents(h.db, task.id).some((event) => event.kind === "quota_retry")).toBe(true);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("auth-required error blocks the task", async () => {
    const h = makeHarness({ mode: "single-pass", workerScripts: [[{ kind: "auth" }]] });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("blocked");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("blocked");
    expect(t.resultSummary).toContain("agy login");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("generic error fails the task with redacted error_text and notifies with persisted message", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "error", message: `upload failed with token ${SECRET}` }]],
    });
    const notices: Array<{ text: string; taskId: string; message?: { id: number; taskId: string | null; content: string } }> = [];
    h.deps.notify = (text, taskId, message) => notices.push({ text, taskId, message });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("failed");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("failed");
    expect(t.failCount).toBe(1);
    expect(t.errorText).toContain("[REDACTED]");
    expect(t.errorText).not.toContain(SECRET);
    const rows = h.db
      .query<{ id: number; task_id: string | null; content: string }, [string]>(
        "SELECT id, task_id, content FROM messages WHERE task_id = ?",
      )
      .all(task.id);
    expect(rows).toHaveLength(1);
    expect(notices).toEqual([
      {
        taskId: task.id,
        text: `Task ${task.id} failed: upload failed with token [REDACTED]`,
        message: expect.objectContaining({ id: rows[0]!.id, taskId: task.id, content: rows[0]!.content }),
      },
    ]);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("push_failed fails the task, persists one redacted system message, and notifies", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "ready to push" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    h.deps.pushBranch = async () => {
      throw new Error(`git push rejected token=${SECRET}`);
    };
    const notices: Array<{ text: string; taskId: string; message?: { id: number; taskId: string | null; content: string } }> = [];
    h.deps.notify = (text, taskId, message) => notices.push({ text, taskId, message });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome).toEqual({ kind: "failed", reason: "push_failed" });
    const rows = h.db
      .query<{ id: number; task_id: string | null; content: string }, [string]>(
        "SELECT id, task_id, content FROM messages WHERE task_id = ?",
      )
      .all(task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toBe(`Task ${task.id} failed: git push rejected token=[REDACTED]`);
    expect(notices).toEqual([
      {
        taskId: task.id,
        text: `Task ${task.id} failed: git push rejected token=[REDACTED]`,
        message: expect.objectContaining({ id: rows[0]!.id, taskId: task.id, content: rows[0]!.content }),
      },
    ]);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("exception escaping runPipelineInner fails the task, persists one redacted system message, and notifies", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [],
    });
    h.runner.startSession = async () => {
      throw new Error(`spawn crashed with token=${SECRET}`);
    };
    const notices: Array<{ text: string; taskId: string; message?: { id: number; taskId: string | null; content: string } }> = [];
    h.deps.notify = (text, taskId, message) => notices.push({ text, taskId, message });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("failed");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("failed");
    expect(t.errorText).toBe("spawn crashed with token=[REDACTED]");
    const rows = h.db
      .query<{ id: number; task_id: string | null; content: string }, [string]>(
        "SELECT id, task_id, content FROM messages WHERE task_id = ?",
      )
      .all(task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toBe(`Task ${task.id} failed: spawn crashed with token=[REDACTED]`);
    expect(notices).toEqual([
      {
        taskId: task.id,
        text: `Task ${task.id} failed: spawn crashed with token=[REDACTED]`,
        message: expect.objectContaining({ id: rows[0]!.id, taskId: task.id, content: rows[0]!.content }),
      },
    ]);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("agent blocking the task itself stops the pipeline and keeps the question", async () => {
    const { repoPath } = setupRepo();
    const db = openDatabase(":memory:");
    const config = makeConfig(repoPath, { mode: "single-pass" });
    const task = createTask(
      db,
      { title: "Ask first", body: "", projectSlug: "sample", workflow: "single-pass" },
      1000,
    );
    const broker = new ApprovalBroker(db, [SECRET]);
    const runner = new FakeRunner([
      [
        {
          kind: "text",
          text: "asking the human",
          before: () => {
            blockTask(db, task.id, "Which database engine should I use?");
          },
        },
      ],
    ]);
    const deps: WorkerDeps = {
      db,
      config,
      secrets: [SECRET],
      runner,
      judgeRunner: new FakeRunner([]),
      approvals: broker,
      project: config.projects[0]!,
      timeouts: { taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS, approvalTimeoutMs: 5000 },
    };

    const outcome = await runTaskPipeline(deps, task);

    expect(outcome.kind).toBe("stopped");
    const t = getTask(db, task.id)!;
    expect(t.status).toBe("blocked");
    expect(t.resultSummary).toBe("Which database engine should I use?");
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

describe("runTaskPipeline approvals", () => {
  test("permission request waits for a human, redacts the preview, resumes on allow", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [
        [{ kind: "permission", title: "run shell", preview: `deploy --token ${SECRET}`, text: "finished after approval" }],
      ],
    });
    const notifyCalls: Array<{ text: string; taskId: string; options?: { excludeSource?: "cli" | "telegram" } }> = [];
    h.deps.notify = (text, taskId, _message, options) => {
      notifyCalls.push({ text, taskId, ...(options !== undefined ? { options } : {}) });
    };
    const task = makeTask(h.db, "single-pass");

    const pending = runTaskPipeline(h.deps, task);
    await pollUntil(() => getTask(h.db, task.id)?.status === "waiting_approval", LOAD_BUDGET_MS);

    const list = h.broker.listPending();
    expect(list.length).toBe(1);
    expect(list[0]!.title).toBe("run shell");
    const record = getApprovalRecord(h.db, list[0]!.approvalId)!;
    expect(record.status).toBe("pending");
    expect(record.taskId).toBe(task.id);
    expect(record.preview).toContain("[REDACTED]");
    expect(record.preview).not.toContain(SECRET);
    const messages = h.db
      .query<{ content: string }, [string]>("SELECT content FROM messages WHERE task_id = ?")
      .all(task.id);
    expect(messages.some((m) => m.content.startsWith("Approval needed for run shell"))).toBe(true);
    expect(messages.some((m) => m.content.includes(SECRET))).toBe(false);
    expect(messages.some((m) => m.content.includes("herald task approve"))).toBe(true);
    expect(messages.some((m) => m.content.includes(record.preview))).toBe(false);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]!.taskId).toBe(task.id);
    expect(notifyCalls[0]!.text).toStartWith("Approval needed for run shell");
    expect(notifyCalls[0]!.options).toEqual({ excludeSource: "telegram" });

    expect(h.broker.resolve(list[0]!.approvalId, true, "cli")).toEqual({
      ok: true,
      scope: "once",
      suggestedRule: null,
      taskId: task.id,
    });
    expect(h.broker.resolve(list[0]!.approvalId, false, "cli")).toEqual({
      ok: false,
      reason: "already_resolved",
    });

    const outcome = await pending;
    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(h.runner.decisions).toEqual(["allow"]);
    const resolved = listTaskEvents(h.db, task.id).find((event) => event.kind === "approval_resolved");
    expect(resolved?.payload).toEqual({ decision: "allow" });
    expect(h.broker.hasPending()).toBe(false);
  }, TIMING_TEST_TIMEOUT_MS);

  test("approval timeout denies, persists timeout status, and the task continues", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [
        [{ kind: "permission", title: "run shell", preview: "rm -rf tmp/build", text: "finished after deny" }],
      ],
      approvalTimeoutMs: 120,
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(h.runner.decisions).toEqual(["deny"]);
    expect(h.broker.hasPending()).toBe(false);
    const rows = h.db.query<{ status: string }, []>("SELECT status FROM approvals").all();
    expect(rows.some((row) => row.status === "timeout")).toBe(true);
    expect(getTask(h.db, task.id)?.status).toBe("done");
  }, TIMING_TEST_TIMEOUT_MS);

  test("waiting for an approval freezes the task timeout clock", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [
        [{ kind: "permission", title: "run shell", preview: "bun install", text: "finished after slow approval" }],
      ],
      // The clock is armed before the workspace phase, so the budget has to
      // carry that phase; the approval below outlasts the whole budget.
      taskTimeoutMs: LOAD_BUDGET_MS,
      approvalTimeoutMs: 2 * LOAD_BUDGET_MS,
    });
    const task = makeTask(h.db, "single-pass");

    const pending = runTaskPipeline(h.deps, task);
    await pollUntil(() => h.broker.listPending().length === 1, LOAD_BUDGET_MS);
    // Longer than the WHOLE task budget: however much of it the workspace phase
    // spent before the clock froze, a running clock would have expired by now.
    await new Promise((resolve) => setTimeout(resolve, LOAD_BUDGET_MS + 200));
    expect(getTask(h.db, task.id)?.status).toBe("waiting_approval");
    const list = h.broker.listPending();
    h.broker.resolve(list[0]!.approvalId, true, "cli");

    const outcome = await pending;
    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(getTask(h.db, task.id)?.errorText).toBeNull();
  }, TIMING_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Timeouts and external stop
// ---------------------------------------------------------------------------

describe("runTaskPipeline timeouts", () => {
  test("task timeout fails a hanging worker and notifies", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "hang" }]],
      // Armed before the workspace phase, the timeout must give that phase the
      // load budget: only a timeout firing while the worker hangs has a
      // session to cancel.
      taskTimeoutMs: LOAD_BUDGET_MS,
      approvalTimeoutMs: 5000,
    });
    const notices: Array<{ text: string; taskId?: string }> = [];
    h.deps.notify = (text, taskId) => notices.push({ text, taskId });
    const task = makeTask(h.db, "single-pass");

    const run = runTaskPipeline(h.deps, task);
    // The worker has to be hanging before the timeout fires: poll for its
    // prompt while the run is pending instead of trusting the budget.
    await pollUntil(() => h.runner.prompts.length === 1, LOAD_BUDGET_MS);
    const outcome = await run;

    expect(outcome.kind).toBe("failed");
    const t = getTask(h.db, task.id)!;
    expect(t.status).toBe("failed");
    expect(t.errorText).toMatch(/timed out/i);
    expect(h.runner.cancelCalls.length).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.taskId).toBe(task.id);
    expect(notices[0]!.text).toMatch(new RegExp(`^Task ${task.id} timed out after \\d+ s$`));
  }, TIMING_TEST_TIMEOUT_MS);

  test("external stop leaves the task in_progress for startup recovery", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "hang" }]],
      taskTimeoutMs: 10_000,
    });
    const task = makeTask(h.db, "single-pass");
    const controller = new AbortController();

    const pending = runTaskPipeline(h.deps, task, { signal: controller.signal });
    await pollUntil(() => h.runner.prompts.length === 1, LOAD_BUDGET_MS);
    controller.abort();

    const outcome = await pending;
    expect(outcome.kind).toBe("stopped");
    expect(getTask(h.db, task.id)?.status).toBe("in_progress");
  }, TIMING_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Worker inactivity / stall watchdog
// ---------------------------------------------------------------------------

describe("runTaskPipeline worker inactivity watchdog", () => {
  test("silent hung worker aborts at inactivity timeout, emits worker_stalled with redacted lastTool, and notifies", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerInactivityTimeoutMs: 120,
      workerScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId, opts }) => {
              opts?.onEvent?.({
                type: "tool_call",
                sessionId,
                update: "tool_call",
                toolCall: {
                  toolCallId: "tc_1",
                  name: "run_command",
                  kind: "execute",
                  title: `run_command: deploy --token ${SECRET}`,
                  status: "in_progress",
                  paths: [],
                },
              });
              return await hangUntilAborted(opts);
            },
          },
        ],
      ],
    });
    const notices: Array<{ text: string; taskId: string }> = [];
    h.deps.notify = (text, taskId) => notices.push({ text, taskId });
    const stages: Array<{ stage: string; info?: Record<string, unknown> }> = [];
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task, {
      onStage: (stage, info) => stages.push({ stage, info }),
    });

    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toBe(
      "Worker stalled: no ACP activity for 1s (last tool: run_command: deploy --token [REDACTED])",
    );
    const failed = getTask(h.db, task.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.errorText).toBe(
      "Worker stalled: no ACP activity for 1s (last tool: run_command: deploy --token [REDACTED])",
    );
    expect(failed.errorText).not.toContain(SECRET);
    expect(h.runner.cancelCalls).toHaveLength(1);
    expect(h.runner.closedSessions).toHaveLength(1);

    const stalledEvent = listTaskEvents(h.db, task.id).find((e) => e.kind === "worker_stalled");
    expect(stalledEvent).toBeDefined();
    expect(stalledEvent!.payload).toEqual({
      idleSec: 1,
      lastTool: "run_command: deploy --token [REDACTED]",
    });
    expect(JSON.stringify(stalledEvent!.payload)).not.toContain(SECRET);

    expect(notices).toHaveLength(1);
    expect(notices[0]!.taskId).toBe(task.id);
    expect(notices[0]!.text).toBe(
      `Task ${task.id} failed: Worker stalled: no ACP activity for 1s (last tool: run_command: deploy --token [REDACTED])`,
    );
    expect(stages.some((s) => s.stage === "failed" && s.info?.reason === "worker_stalled")).toBe(true);
  }, TIMING_TEST_TIMEOUT_MS);

  test("silent hung worker with no prior tool reports last tool: none", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerInactivityTimeoutMs: 120,
      workerScripts: [[{ kind: "hang" }]],
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toBe("Worker stalled: no ACP activity for 1s (last tool: none)");
    const failed = getTask(h.db, task.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.errorText).toBe("Worker stalled: no ACP activity for 1s (last tool: none)");
    const stalledEvent = listTaskEvents(h.db, task.id).find((e) => e.kind === "worker_stalled");
    expect(stalledEvent?.payload).toEqual({ idleSec: 1, lastTool: null });
  }, TIMING_TEST_TIMEOUT_MS);

  test("periodic inbound ACP events keep resetting the inactivity timer past the timeout window", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerInactivityTimeoutMs: 160,
      workerScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId, opts }) => {
              const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
              const emit = (ev: Parameters<NonNullable<SendPromptOptions["onEvent"]>>[0]) => {
                if (opts?.signal?.aborted) {
                  throw new AcpTurnError("Turn cancelled by abort", { cancelled: true });
                }
                opts?.onEvent?.(ev);
              };

              // Total elapsed ~360ms (> 2x the 160ms inactivity window), with an event every ~60ms.
              await sleep(60);
              emit({ type: "thought", sessionId });
              await sleep(60);
              emit({ type: "text_delta", sessionId, text: "working " });
              await sleep(60);
              emit({
                type: "tool_call",
                sessionId,
                update: "tool_call",
                toolCall: { toolCallId: "tc_1", name: "run_command", kind: "execute", title: "bun test", status: "in_progress", paths: [] },
              });
              await sleep(60);
              emit({
                type: "tool_call",
                sessionId,
                update: "tool_call_update",
                toolCall: { toolCallId: "tc_1", name: "run_command", kind: "execute", title: "bun test", status: "completed", paths: [] },
              });
              await sleep(60);
              emit({ type: "usage", sessionId, used: 100, size: 1000, source: "usage_update" });
              await sleep(60);
              emit({ type: "text_delta", sessionId, text: "done" });
              return turnResult(sessionId, "completed after steady streaming");
            },
          },
        ],
      ],
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(h.runner.cancelCalls).toHaveLength(0);
    expect(listTaskEvents(h.db, task.id).some((e) => e.kind === "worker_stalled")).toBe(false);
  }, TIMING_TEST_TIMEOUT_MS);

  test("waiting_approval pauses the inactivity timer so slow human approval never stalls", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      approvalTimeoutMs: 5000,
      workerInactivityTimeoutMs: 140,
      workerScripts: [
        [
          {
            kind: "permission",
            title: "run shell",
            preview: "bun test",
            text: "finished cleanly after slow human approval",
          },
        ],
      ],
    });
    const task = makeTask(h.db, "single-pass");

    const pending = runTaskPipeline(h.deps, task);
    await pollUntil(() => getTask(h.db, task.id)?.status === "waiting_approval", LOAD_BUDGET_MS);

    // Wait > 2.5x the inactivity timeout while waiting for the human decision.
    await new Promise((resolve) => setTimeout(resolve, 360));
    expect(getTask(h.db, task.id)?.status).toBe("waiting_approval");
    expect(h.runner.cancelCalls).toHaveLength(0);

    const list = h.broker.listPending();
    expect(list).toHaveLength(1);
    h.broker.resolve(list[0]!.approvalId, true, "cli");

    const outcome = await pending;
    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(listTaskEvents(h.db, task.id).some((e) => e.kind === "worker_stalled")).toBe(false);
  }, TIMING_TEST_TIMEOUT_MS);

  test("inactivity timer resumes after approval resolves and catches a subsequent hang", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      approvalTimeoutMs: 5000,
      workerInactivityTimeoutMs: 140,
      workerScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId, opts }) => {
              const decision = await opts!.onPermissionRequest!({
                sessionId,
                requestId: 1,
                toolCallId: "tc_perm",
                kind: "tool",
                title: "deploy script",
                preview: "deploy.sh",
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
                reason: "requires approval",
                signal: new AbortController().signal,
              });
              expect(decision).toBe("allow");
              // Now hang silently after approval was granted.
              return await hangUntilAborted(opts);
            },
          },
        ],
      ],
    });
    const task = makeTask(h.db, "single-pass");

    const pending = runTaskPipeline(h.deps, task);
    await pollUntil(() => getTask(h.db, task.id)?.status === "waiting_approval", LOAD_BUDGET_MS);

    // Pause longer than the inactivity window while waiting_approval.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(getTask(h.db, task.id)?.status).toBe("waiting_approval");

    const list = h.broker.listPending();
    h.broker.resolve(list[0]!.approvalId, true, "cli");

    const outcome = await pending;
    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toBe("Worker stalled: no ACP activity for 1s (last tool: deploy script)");
    expect(getTask(h.db, task.id)?.status).toBe("failed");
    expect(listTaskEvents(h.db, task.id).some((e) => e.kind === "worker_stalled")).toBe(true);
  }, TIMING_TEST_TIMEOUT_MS);

  test("AI supervisor evaluation pauses the inactivity timer so slow supervisor never triggers a stall", async () => {
    const h = makeHarness({
      mode: "single-pass",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerInactivityTimeoutMs: 120,
      workerScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId, opts }) => {
              const decision = await opts!.onPermissionRequest!({
                sessionId,
                requestId: 1,
                toolCallId: "tc_sup",
                kind: "tool",
                title: "check curl",
                preview: "curl https://example.com",
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
                reason: "grey-zone command",
                supervisorEligible: true,
                signal: new AbortController().signal,
              });
              expect(decision).toBe("allow");
              return turnResult(sessionId, "completed after slow supervisor");
            },
          },
        ],
      ],
    });
    h.deps.supervisor = async () => {
      await new Promise((resolve) => setTimeout(resolve, 280));
      return { decision: "allow", reason: "safe read-only check" };
    };
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(listTaskEvents(h.db, task.id).some((e) => e.kind === "worker_stalled")).toBe(false);
  }, TIMING_TEST_TIMEOUT_MS);

  test("workerInactivityTimeoutSec = 0 disables the inactivity watchdog", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerInactivityTimeoutSec: 0,
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId }) => {
              await new Promise((resolve) => setTimeout(resolve, 220));
              return turnResult(sessionId, "finished silent build");
            },
          },
        ],
      ],
    });
    const task = makeTask(h.db, "single-pass");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)?.status).toBe("done");
    expect(h.runner.cancelCalls).toHaveLength(0);
    expect(listTaskEvents(h.db, task.id).some((e) => e.kind === "worker_stalled")).toBe(false);
  }, TIMING_TEST_TIMEOUT_MS);

  test("stalled judge turn aborts the judge session and fails with worker_stalled", async () => {
    const h = makeHarness({
      mode: "gated",
      taskTimeoutMs: PIPELINE_TASK_TIMEOUT_MS,
      workerInactivityTimeoutMs: 120,
      workerScripts: [[{ kind: "text", text: "worker finished cleanly" }]],
      judgeScripts: [
        [
          {
            kind: "custom",
            run: async ({ sessionId, opts }) => {
              opts?.onEvent?.({
                type: "tool_call",
                sessionId,
                update: "tool_call",
                toolCall: {
                  toolCallId: "tc_judge",
                  name: "read_file",
                  kind: "read",
                  title: "read_file src/app.ts",
                  status: "in_progress",
                  paths: [],
                },
              });
              return await hangUntilAborted(opts);
            },
          },
        ],
      ],
    });
    const task = makeTask(h.db, "gated");

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toBe("Worker stalled: no ACP activity for 1s (last tool: read_file src/app.ts)");
    expect(h.judge.cancelCalls).toHaveLength(1);
    expect(h.runner.cancelCalls).toHaveLength(0);
    const stalledEvent = listTaskEvents(h.db, task.id).find((e) => e.kind === "worker_stalled");
    expect(stalledEvent?.payload).toEqual({ idleSec: 1, lastTool: "read_file src/app.ts" });
  }, TIMING_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// state.ts worker-facing additions
// ---------------------------------------------------------------------------

describe("approval record helpers", () => {
  test("create/get/resolve approval records are first-resolution-wins", () => {
    const db = openDatabase(":memory:");
    const task = createTask(db, { title: "T", body: "", projectSlug: "s", workflow: "gated" }, 10);
    const record = createApprovalRecord(
      db,
      { taskId: task.id, toolCallId: "tc1", preview: "git push origin release" },
      20,
    );
    expect(record.id).toMatch(/^a_[0-9a-f]{12}$/);
    expect(record.status).toBe("pending");
    expect(record.createdAt).toBe(20);
    expect(getApprovalRecord(db, record.id)?.preview).toBe("git push origin release");
    const resolved = resolveApprovalRecord(db, record.id, "approved", "telegram", 30);
    expect(resolved?.status).toBe("approved");
    expect(resolved?.resolvedBy).toBe("telegram");
    expect(resolved?.resolvedAt).toBe(30);
    expect(resolveApprovalRecord(db, record.id, "denied", "cli", 40)).toBeNull();
    expect(getApprovalRecord(db, "a_missing00000")).toBeNull();
    db.close();
  });
});

describe("worker-facing task transitions", () => {
  test("startTask, markWaitingApproval, resumeTaskFromApproval, attach, setSession", () => {
    const db = openDatabase(":memory:");
    const task = createTask(db, { title: "T2", body: "", projectSlug: "s", workflow: "single-pass" }, 10);

    const started = startTask(
      db,
      task.id,
      { acpSessionId: "sess-1", workspacePath: "/tmp/w", branchName: "b", baseCommit: "abc" },
      20,
    );
    expect(started.status).toBe("in_progress");
    expect(started.startedAt).toBe(20);
    expect(started.acpSessionId).toBe("sess-1");
    expect(started.retryAfter).toBeNull();
    expect(listTaskEvents(db, task.id).some((event) => event.kind === "started")).toBe(true);
    expect(() => startTask(db, task.id, undefined, 25)).toThrow("and cannot be started");

    const waiting = markWaitingApproval(db, task.id, 30);
    expect(waiting.status).toBe("waiting_approval");
    expect(listTaskEvents(db, task.id).some((event) => event.kind === "waiting_approval")).toBe(true);

    const resumed = resumeTaskFromApproval(db, task.id, "allow", 40);
    expect(resumed.status).toBe("in_progress");
    const event = listTaskEvents(db, task.id).find((candidate) => candidate.kind === "approval_resolved");
    expect(event?.payload).toEqual({ decision: "allow" });

    // Tolerant when the task is no longer waiting_approval.
    expect(resumeTaskFromApproval(db, task.id, "deny", 50).status).toBe("in_progress");

    const attached = attachTaskWorkspace(
      db,
      task.id,
      { workspacePath: "/w", branchName: "b2", baseCommit: "def" },
      60,
    );
    expect(attached.workspacePath).toBe("/w");
    expect(attached.branchName).toBe("b2");
    expect(attached.baseCommit).toBe("def");
    expect(listTaskEvents(db, task.id).some((candidate) => candidate.kind === "worktree_ready")).toBe(true);

    const withSession = setTaskSessionId(db, task.id, "sess-9", 70);
    expect(withSession.acpSessionId).toBe("sess-9");
    expect(withSession.startedAt).toBe(20);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// KanbanDispatcher
// ---------------------------------------------------------------------------

describe("KanbanDispatcher", () => {
  function makeDispatcher(opts: {
    pipeline: (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<PipelineOutcome | void>;
    pollIntervalMs?: number;
    maxInProgress?: number;
    now?: () => number;
  }): { dispatcher: KanbanDispatcher; db: Database; events: DispatcherEvent[]; repoPath: string } {
    const { repoPath } = setupRepo();
    const db = openDatabase(":memory:");
    const config = makeConfig(repoPath, { mode: "single-pass" });
    const events: DispatcherEvent[] = [];
    const dispatcher = new KanbanDispatcher(
      {
        db,
        config,
        secrets: [SECRET],
        pipeline: opts.pipeline,
        now: opts.now,
        pollIntervalMs: opts.pollIntervalMs,
      },
      { maxInProgress: opts.maxInProgress },
    );
    dispatcher.onEvent = (event) => events.push(event);
    return { dispatcher, db, events, repoPath };
  }

  test("runs one task at a time in priority order", async () => {
    const gates = new Map<string, () => void>();
    const startedOrder: string[] = [];
    const { dispatcher, db } = makeDispatcher({
      pipeline: (task) =>
        new Promise<PipelineOutcome>((resolve) => {
          startedOrder.push(task.id);
          gates.set(task.id, () => resolve({ kind: "done" }));
        }),
    });
    const low = createTask(db, { title: "Low", body: "", projectSlug: "sample", workflow: "single-pass", priority: 1 }, 100);
    const high = createTask(db, { title: "High", body: "", projectSlug: "sample", workflow: "single-pass", priority: 5 }, 101);

    await dispatcher.start();
    await pollUntil(() => dispatcher.inProgress === 1, 2000);
    expect(startedOrder).toEqual([high.id]);
    expect(getTask(db, low.id)?.status).toBe("ready");

    gates.get(high.id)!();
    await pollUntil(() => startedOrder.length === 2, 2000);
    expect(startedOrder).toEqual([high.id, low.id]);
    gates.get(low.id)!();
    await pollUntil(() => dispatcher.inProgress === 0, 2000);
    await dispatcher.stop();
    expect(dispatcher.isRunning).toBe(false);
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("wake() picks up a new task well before the poll interval", async () => {
    const { dispatcher, db } = makeDispatcher({
      pipeline: async () => ({ kind: "done" }),
      pollIntervalMs: 30_000,
    });
    await dispatcher.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const t0 = Date.now();
    const task = createTask(db, { title: "Wake me", body: "", projectSlug: "sample", workflow: "single-pass" }, 100);
    dispatcher.wake();
    await pollUntil(() => getTask(db, task.id)?.status === "in_progress", 5000);
    expect(Date.now() - t0).toBeLessThan(10_000);
    await dispatcher.stop();
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("a failing poll tick (SQLITE_BUSY past busy_timeout) is reported via onError and the loop keeps dispatching", async () => {
    const { repoPath } = setupRepo();
    const realDb = openDatabase(":memory:");
    let busyLeft = 0; // the fault is armed only once the loop is already running
    const db = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (...args: unknown[]) => {
            if (busyLeft > 0) {
              busyLeft -= 1;
              throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
            }
            return (target.query as (...queryArgs: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Database;
    const errors: unknown[] = [];
    const dispatcher = new KanbanDispatcher(
      {
        db,
        config: makeConfig(repoPath, { mode: "single-pass" }),
        secrets: [SECRET],
        pipeline: async () => ({ kind: "done" }),
        pollIntervalMs: 20,
      },
      { maxInProgress: 1 },
    );
    dispatcher.onError = (err) => errors.push(err);
    await dispatcher.start();

    // The next tick hits the busy database; the loop must survive it ...
    busyLeft = 1;
    dispatcher.wake();
    await pollUntil(() => errors.length === 1, 5000);
    expect((errors[0] as Error).message).toBe("database is locked");

    // ... and still pick up work on a later tick (no rejected loop promise).
    const task = createTask(realDb, { title: "After the hiccup", body: "", projectSlug: "sample", workflow: "single-pass" }, 100);
    dispatcher.wake();
    await pollUntil(() => getTask(realDb, task.id)?.status === "in_progress", 5000);
    expect(errors).toHaveLength(1);
    await dispatcher.stop();
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("start() recovers interrupted tasks and runs them", async () => {
    let pipelineCalls = 0;
    const { dispatcher, db, events } = makeDispatcher({
      pipeline: async () => {
        pipelineCalls++;
        return { kind: "done" };
      },
    });
    const task = createTask(db, { title: "Interrupted", body: "", projectSlug: "sample", workflow: "single-pass" }, 100);
    db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [task.id]);

    const recovered = await dispatcher.start();
    expect(recovered.map((t) => t.id)).toEqual([task.id]);
    await pollUntil(() => events.some((event) => event.type === "task_finished"), 2000);

    const recoveredIndex = events.findIndex((event) => event.type === "recovered");
    const startedIndex = events.findIndex((event) => event.type === "task_started");
    expect(recoveredIndex).toBeGreaterThanOrEqual(0);
    expect(recoveredIndex).toBeLessThan(startedIndex);
    expect(pipelineCalls).toBe(1);
    const messages = db.query<{ content: string }, []>("SELECT content FROM messages").all();
    expect(messages.some((m) => m.content.includes("Recovered 1 task(s) after daemon restart"))).toBe(true);
    await dispatcher.stop();
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("stop() aborts the in-flight pipeline", async () => {
    let sawAbort = false;
    const { dispatcher, db } = makeDispatcher({
      pipeline: (_task, { signal }) =>
        new Promise<PipelineOutcome>((resolve) => {
          signal.addEventListener("abort", () => {
            sawAbort = signal.aborted;
            resolve({ kind: "stopped" });
          });
        }),
    });
    createTask(db, { title: "Stoppable", body: "", projectSlug: "sample", workflow: "single-pass" }, 100);

    await dispatcher.start();
    await pollUntil(() => dispatcher.inProgress === 1, 2000);
    await dispatcher.stop();
    expect(sawAbort).toBe(true);
    expect(dispatcher.isRunning).toBe(false);
    expect(dispatcher.inProgress).toBe(0);
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("resolveApproval delegates to the shared broker (first resolution wins)", async () => {
    const { dispatcher, db } = makeDispatcher({ pipeline: async () => ({ kind: "done" }) });
    const task = createTask(db, { title: "Approvable", body: "", projectSlug: "sample", workflow: "gated" }, 100);
    const pending = dispatcher.approvals.register({
      taskId: task.id,
      title: "run shell",
      kind: "tool",
      preview: "git push origin release",
    });

    expect(dispatcher.resolveApproval(pending.approvalId, true, "cli")).toEqual({
      ok: true,
      scope: "once",
      suggestedRule: null,
      taskId: task.id,
    });
    expect(dispatcher.resolveApproval(pending.approvalId, false, "cli")).toEqual({
      ok: false,
      reason: "already_resolved",
    });
    expect(dispatcher.resolveApproval("a_missing00000", true, "cli")).toEqual({ ok: false, reason: "not_found" });
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("honors retry_after with the injected clock", async () => {
    let now = 1000;
    const { dispatcher, db } = makeDispatcher({
      pipeline: async () => ({ kind: "done" }),
      pollIntervalMs: 40,
      now: () => now,
    });
    const task = createTask(db, { title: "Delayed", body: "", projectSlug: "sample", workflow: "single-pass" }, 900);
    scheduleQuotaRetry(db, task.id, 500, 1000);
    expect(getTask(db, task.id)?.retryAfter).toBe(1500);

    await dispatcher.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(getTask(db, task.id)?.status).toBe("ready");

    now = 1600;
    await pollUntil(() => getTask(db, task.id)?.status === "in_progress", 2000);
    await dispatcher.stop();
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("emits approval_needed when a pipeline registers a pending approval", async () => {
    const { dispatcher, db, events } = makeDispatcher({ pipeline: async () => ({ kind: "done" }) });
    const task = createTask(db, { title: "Needs OK", body: "", projectSlug: "sample", workflow: "gated" }, 100);
    await dispatcher.start();

    const pending = dispatcher.approvals.register({
      taskId: task.id,
      title: "run shell",
      kind: "tool",
      preview: "drop table users",
    });
    await pollUntil(() => events.some((event) => event.type === "approval_needed"), 2000);
    const approvalEvents = events.filter(
      (event): event is Extract<DispatcherEvent, { type: "approval_needed" }> => event.type === "approval_needed",
    );
    expect(approvalEvents.length).toBe(1);
    expect(approvalEvents[0]!.approval.approvalId).toBe(pending.approvalId);
    await dispatcher.stop();
  }, DISPATCHER_TEST_TIMEOUT_MS);

  // `herald task cancel` vs a running worker (Task 11, judge round 1)

  test("a tick whose pipeline settles after `task cancel` neither rejects nor resurrects the task", async () => {
    let finishPipeline: (() => void) | null = null;
    const { dispatcher, db, events } = makeDispatcher({
      pipeline: (task) =>
        new Promise<PipelineOutcome>((_resolve, reject) => {
          // The real worker's finalisation would try to complete a task that
          // the user cancelled meanwhile; completeTask throws for it, so the
          // pipeline settles with a rejection after the cancel.
          finishPipeline = () => {
            try {
              completeTask(db, task.id, "late", 999);
            } catch (err) {
              reject(new Error(err instanceof Error ? err.message : String(err)));
              return;
            }
            reject(new Error("completeTask unexpectedly accepted a cancelled task"));
          };
        }),
    });
    const task = createTask(db, { title: "Cancel me", body: "", projectSlug: "sample", workflow: "single-pass" }, 100);
    await dispatcher.start();
    await pollUntil(() => dispatcher.inProgress === 1 && finishPipeline !== null, 2000);

    cancelTask(db, task.id, "cli", 200);
    expect(getTask(db, task.id)?.status).toBe("cancelled");
    finishPipeline!();
    await pollUntil(() => dispatcher.inProgress === 0, 2000);
    await dispatcher.stop();

    expect(getTask(db, task.id)?.status).toBe("cancelled");
    const finished = events.filter((event) => event.type === "task_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.task.status).toBe("cancelled");
    const kinds = listTaskEvents(db, task.id).map((event) => event.kind);
    expect(kinds).not.toContain("done");
    expect(kinds).not.toContain("failed");
    expect(kinds.at(-1)).toBe("cancelled");
  }, DISPATCHER_TEST_TIMEOUT_MS);

  test("an approval waiter is released as soon as `task cancel` settles its row (no timeout wait)", async () => {
    const db = openDatabase(":memory:");
    const task = createTask(db, { title: "Approve me", body: "", projectSlug: "sample", workflow: "single-pass" }, 1);
    startTask(db, task.id, { acpSessionId: "s" }, 2);
    const broker = new ApprovalBroker(db, []);
    const pending = broker.register({
      taskId: task.id,
      acpSessionId: "s",
      title: "shell",
      kind: "tool",
      preview: "rm -rf build",
    });
    const started = Date.now();
    const decision = broker.waitDecision(pending.approvalId, 60_000);
    cancelTask(db, task.id, "cli", 3);
    expect(await decision).toBe("deny");
    expect(Date.now() - started).toBeLessThan(APPROVAL_ROW_POLL_MS * 3);
    expect(getApprovalRecord(db, pending.approvalId)?.status).toBe("cancelled");
    expect(broker.hasPending()).toBe(false);
    db.close();
  });
});

describe("runTaskPipeline MCP server wiring", () => {
  test("passes mcpServers to worker (startSession & loadSession) and judgeMcpServers to judge", async () => {
    const workerServers: acp.McpServer[] = [
      { name: "worker-mcp", command: "node", args: ["worker.js"], env: [] },
    ];
    const judgeServers: acp.McpServer[] = [
      { name: "judge-mcp", command: "node", args: ["judge.js"], env: [] },
    ];
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "did it" }], [{ kind: "text", text: "resumed it" }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }], [{ kind: "text", text: "Verdict: PASS" }]],
    });
    const depsWithMcp: WorkerDeps = {
      ...h.deps,
      mcpServers: workerServers,
      judgeMcpServers: judgeServers,
    };

    const fresh = makeTask(h.db, "gated");
    const resumed = makeTask(h.db, "gated");
    startTask(h.db, resumed.id, { acpSessionId: "resume-mcp-session" }, 1000);

    expect((await runTaskPipeline(depsWithMcp, fresh)).kind).toBe("done");
    expect((await runTaskPipeline(depsWithMcp, resumed)).kind).toBe("done");

    expect(h.runner.startCalls).toHaveLength(1);
    expect(h.runner.startCalls[0]!.mcpServers).toEqual(workerServers);
    expect(h.runner.loadCalls).toHaveLength(1);
    expect(h.runner.loadCalls[0]!.opts?.mcpServers).toEqual(workerServers);

    expect(h.judge.startCalls).toHaveLength(2);
    for (const call of h.judge.startCalls) {
      expect(call.mcpServers).toEqual(judgeServers);
    }
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("v0.5.4 judge empty output retries once without tools and recovers to PASS", async () => {
    const h = makeHarness({
      mode: "gated",
      maxJudgeRounds: 1,
      workerScripts: [[{ kind: "text", text: "implemented fix" }]],
      judgeScripts: [
        [{ kind: "text", text: "" }],
        [{ kind: "text", text: "Looks good.\nVerdict: PASS" }],
      ],
    });
    const task = makeTask(h.db, "gated");
    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");
    expect(h.judge.startCalls).toHaveLength(2);
    expect(getTask(h.db, task.id)!.status).toBe("done");
  }, PIPELINE_TEST_TIMEOUT_MS);
});

describe("v0.6.0 general tasks and workerFallback", () => {
  test("workspaceKind 'none' executes a general task single-pass without git worktree creation", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "checked WordPress banner" }]],
    });
    const generalDir = mkdtempSync(join(tmpdir(), "herald-general-ws-"));
    roots.push(generalDir);
    const task = createTask(
      h.db,
      {
        title: "General non-git task",
        body: "Run operational check",
        projectSlug: "general",
        workflow: "gated",
      },
      1000,
    );
    const outcome = await runTaskPipeline(
      {
        ...h.deps,
        workspaceKind: "none",
        project: {
          slug: "general",
          name: "General",
          paths: [generalDir],
          defaultBranch: "main",
          skillsRepo: "read",
        },
      },
      task,
    );
    expect(outcome.kind).toBe("done");
    expect(h.runner.startCalls).toHaveLength(1);
    expect(h.runner.startCalls[0]!.cwd).toBe(h.deps.homeDir!);
    expect(h.judge.startCalls).toHaveLength(0);
    const saved = getTask(h.db, task.id)!;
    expect(saved.status).toBe("done");
    expect(saved.resultSummary).toContain("checked WordPress banner");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("fallbackModels switches via setModel on quota error before entering backoff", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [
        [{ kind: "quota" }],
        [{ kind: "text", text: "succeeded on fallback model" }],
      ],
    });
    const task = makeTask(h.db, "single-pass");
    const outcome = await runTaskPipeline(
      {
        ...h.deps,
        fallbackModels: ["fallback-model-a"],
      },
      task,
    );
    expect(outcome.kind).toBe("done");
    expect(h.runner.setModelCalls).toEqual([{ sessionId: "s_0", model: "fallback-model-a" }]);
    const saved = getTask(h.db, task.id)!;
    expect(saved.status).toBe("done");
    expect(saved.retryAfter).toBeNull();
  }, PIPELINE_TEST_TIMEOUT_MS);
});

describe("completion notice, summary head preservation, and active-branch sync", () => {
  test("extractFinalSummaryExcerpt preserves the opening summary and appends ellipsis on a clean boundary", () => {
    const opening = "### Summary\n\nFixed portal waves rendering and updated regression tests.";
    const trailing = Array.from(
      { length: 30 },
      (_, i) => `- Updated src/portal/portal-waves.service.ts#L${80 + i}-L${90 + i} for wave ${i + 1}`,
    ).join("\n");
    const excerpt = extractFinalSummaryExcerpt(`${opening}\n\n${trailing}`, 400);

    expect(excerpt.length).toBeLessThanOrEqual(400);
    expect(excerpt).toStartWith(opening);
    expect(excerpt).toEndWith("\n…");
    expect(excerpt).not.toStartWith("…");
    expect(excerpt).not.toContain("…ortal/portal-waves.service.ts");
    expect(excerpt).not.toContain("wave 30");
  });

  test("extractFinalSummaryExcerpt snaps to paragraph, line, and word boundaries and handles edge cases", () => {
    expect(extractFinalSummaryExcerpt("short summary", 50)).toBe("short summary");
    expect(extractFinalSummaryExcerpt("short summary", 0)).toBe("");
    expect(extractFinalSummaryExcerpt("short summary", 1)).toBe("…");

    // Paragraph boundary within the final 35% of the budget.
    const paraText = "Opening line.\n\nSecond paragraph.\n\nThird long paragraph that exceeds the cap.";
    expect(extractFinalSummaryExcerpt(paraText, 40)).toBe("Opening line.\n\nSecond paragraph.\n…");

    // Line boundary within the final 20% of the budget.
    const lineText = "Alpha summary line\nBeta detail line\nGamma overflow line";
    expect(extractFinalSummaryExcerpt(lineText, 42)).toBe("Alpha summary line\nBeta detail line\n…");

    // Word boundary on a single long line (never cuts mid-word).
    const singleLine = "Implemented head truncation cleanly across worker completion summary notices";
    const wordCut = extractFinalSummaryExcerpt(singleLine, 40);
    expect(wordCut.length).toBeLessThanOrEqual(40);
    expect(wordCut).toBe("Implemented head truncation cleanly…");

    // Single unbroken token longer than maxChars falls back to hard cut + ellipsis.
    expect(extractFinalSummaryExcerpt("abcdefghijklmnopqrstuvwxyz", 10)).toBe("abcdefghi…");

    // Does not split a UTF-16 surrogate pair at the truncation boundary.
    expect(extractFinalSummaryExcerpt("abc✅defghij", 11)).toBe("abc✅defghij");
    const emojiCut = extractFinalSummaryExcerpt("abc😀defghij", 5);
    expect(emojiCut).toBe("abc…");
  });

  test("formatDoneNotice keeps opening summary lines and appends ellipsis for long bodies", () => {
    const opening = "Fixed portal wave status badge.\nAll unit tests passed.";
    const longTail = Array.from(
      { length: 40 },
      (_, i) => `Reference ${i + 1}: [portal-waves.service.ts](src/portal/portal-waves.service.ts#L84-L92)`,
    ).join("\n");
    const text = formatDoneNotice({
      taskId: "t_head1",
      projectSlug: "sample",
      title: "Fix badge",
      isGeneralTask: false,
      branchName: "herald/t_head1",
      branchPushed: true,
      workerText: `${opening}\n\n${longTail}`,
      commits: ["abc1234 fix: badge"],
      secrets: [],
      maxBodyChars: 240,
    });

    expect(text).toStartWith(
      `Task t_head1 done (sample): Fix badge · branch: herald/t_head1 (pushed)\n\n${opening}`,
    );
    expect(text).toContain("\n…\n\nCommits:\n• abc1234 fix: badge");
    expect(text).not.toContain("…ortal/portal-waves.service.ts");
  });

  test("done notification includes title, branch (pushed), PR URL, commits, and redacted summary head", async () => {
    const openingReport = `Finished cleanly with token=${SECRET}. PR: https://github.com/org/repo/pull/42`;
    const details = Array.from(
      { length: 60 },
      (_, i) => `Detail line ${i + 1}: src/portal/portal-waves.service.ts#L84-L92)`,
    ).join("\n\n");
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      workerScripts: [
        [
          {
            kind: "text",
            text: `${openingReport}\n\n${details}`,
            before: () => commitFile(workerRunner!.lastCwd, "feature.txt", "done\n", "feat: implement feature"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;
    const notices: Array<{ text: string; taskId?: string }> = [];
    h.deps.notify = (text, taskId) => notices.push({ text, taskId });
    const task = createTask(
      h.db,
      { title: "Ship rich done notice", body: "Verify completion notice.", projectSlug: "sample", workflow: "gated" },
      1000,
    );

    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");
    expect(notices).toHaveLength(1);
    const body = notices[0]!.text;
    expect(body).toStartWith(
      `Task ${task.id} done (sample): Ship rich done notice · branch: herald/${task.id} (pushed) · PR: https://github.com/org/repo/pull/42\n\nFinished cleanly with token=[REDACTED].`,
    );
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("…ortal/");
    expect(body).toContain("…\n\nCommits:\n• ");
    expect(body).toContain("feat: implement feature");

    // DB result_summary also preserves the opening report head rather than cutting it off.
    const saved = getTask(h.db, task.id)!;
    expect(saved.resultSummary).toStartWith("Finished cleanly with token=[REDACTED].");
    expect(saved.resultSummary).not.toContain(SECRET);
    expect(saved.resultSummary).not.toStartWith("…");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("formatDoneNotice caps commit bullets at 5 and omits branch for general tasks", () => {
    const text = formatDoneNotice({
      taskId: "t_gen1",
      projectSlug: "general",
      title: "Audit docs",
      isGeneralTask: true,
      branchName: "main",
      workerText: "All docs checked.",
      commits: ["c1", "c2", "c3", "c4", "c5", "c6"],
      secrets: [],
    });
    expect(text).toStartWith("Task t_gen1 done (general): Audit docs\n\nAll docs checked.");
    expect(text).not.toContain("branch:");
    expect(text).not.toContain("Commits:");

    const gitText = formatDoneNotice({
      taskId: "t_git1",
      projectSlug: "sample",
      title: "Multi commit",
      isGeneralTask: false,
      branchName: "feat/foo",
      branchPushed: false,
      workerText: "Done.",
      commits: ["c1", "c2", "c3", "c4", "c5", "c6", "c7"],
      secrets: [],
    });
    expect(gitText).toContain("· branch: feat/foo\n");
    expect(gitText).not.toContain("(pushed)");
    expect(gitText).toContain("• c5");
    expect(gitText).not.toContain("• c6");
    expect(gitText).toContain("• … (+2 more)");
  });

  test("gated pipeline syncs and pushes the branch the worker switched to", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "open_pull_request.sh",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Committed on custom feature branch.",
            before: () => {
              expectOk(gitSync(workerRunner!.lastCwd, ["checkout", "-b", "custom-feature-branch"]), "checkout -b");
              commitFile(workerRunner!.lastCwd, "custom.txt", "hello\n", "feat: commit on custom branch");
            },
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;
    const notices: Array<{ text: string; taskId?: string }> = [];
    h.deps.notify = (text, taskId) => notices.push({ text, taskId });
    const task = createTask(
      h.db,
      { title: "Switch branch test", body: "Verify active branch sync.", projectSlug: "sample", workflow: "gated" },
      1000,
    );

    const outcome = await runTaskPipeline(h.deps, task);
    expect(outcome.kind).toBe("done");
    expect(h.pushCalls).toHaveLength(1);
    expect(h.pushCalls[0]!.branchName).toBe("custom-feature-branch");
    expect(h.finalizerCalls[0]!.ctx.branchName).toBe("custom-feature-branch");
    expect(getTask(h.db, task.id)!.branchName).toBe("custom-feature-branch");
    expect(notices[0]!.text).toContain("branch: custom-feature-branch (pushed)");
  }, PIPELINE_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// False-done prevention (0 commits + blocker text / uncommitted changes)
// ---------------------------------------------------------------------------

describe("detectWorkerBlocker", () => {
  test("detects Russian and English blocker, inability, awaiting-input, PTY, and clean-repo+missing-prereq signals", () => {
    const positives: Array<[string, WorkerBlockerKind]> = [
      ["Задача заблокирована: отсутствует SQL DDL таблицы events. Приложите DDL. git status чистый.", "blocker_declared"],
      ["**Статус:** заблокирована — нет доступа к соседнему репозиторию.", "blocker_declared"],
      ["Работа остаётся заблокированной до получения схемы.", "blocker_declared"],
      ["Блокер: отсутствует файл миграции.", "blocker_declared"],
      ["Task is blocked: missing cross-repo SQL DDL.", "blocker_declared"],
      ["Status: BLOCKED\nWaiting on credentials.", "blocker_declared"],
      ["Blocker: missing production schema.", "blocker_declared"],
      ["Blocker: no access to database.", "blocker_declared"],
      ["Не могу выполнить задачу без актуального SQL DDL.", "cannot_complete"],
      ["Невозможно продолжить реализацию: отсутствует схема таблицы.", "cannot_complete"],
      ["Cannot complete this task because the table DDL lives in another repository.", "cannot_complete"],
      ["I'm unable to proceed without API credentials.", "cannot_complete"],
      ["Пожалуйста, приложите SQL DDL и укажите нужную таблицу.", "awaiting_input"],
      ["Жду вашего подтверждения перед применением изменений.", "awaiting_input"],
      ["Please provide the missing migration DDL before continuing.", "awaiting_input"],
      ["Awaiting user confirmation on which schema to target.", "awaiting_input"],
      ["Возникла ошибка PTY при попытке запустить shell-команду.", "environment_error"],
      ["PTY error: failed to spawn pseudo-terminal.", "environment_error"],
      ["В этом репозитории нет SQL DDL для таблицы orders. `git status` чистый.", "no_changes_with_blocker_context"],
      ["Missing cross-repo schema. Working tree is clean.", "no_changes_with_blocker_context"],
    ];

    for (const [text, expectedKind] of positives) {
      const match = detectWorkerBlocker(text);
      expect(match, `expected blocker match for: ${text}`).not.toBeNull();
      expect(match!.kind).toBe(expectedKind);
    }
  });

  test("ignores normal summaries, read-only audits, negated blockers, product bug descriptions, and fenced code", () => {
    const negatives = [
      "did it",
      "Audited src/auth.ts and documented 3 findings. No code changes were made.",
      "Проанализировал структуру репозитория. Блокеров нет. Изменений не вносил, git status чистый.",
      "Blockers: none. Task is not blocked. Задача не заблокирована.",
      "Блокеры: отсутствуют. Все проверки пройдены.",
      "Found a bug where a user cannot complete checkout when the session token expires.",
      "В ходе аудита обнаружено, что пользователь не может завершить оплату при истёкшем токене.",
      "Checked the blocked tasks queue and verified the transition logic in src/kanban/state.ts.",
      "The task was blocked earlier by an old flag, which is no longer active.",
      "Verified state machine docs.\n```md\nStatus: BLOCKED\nЗадача заблокирована\n```\nAll invariants hold.",
    ];

    for (const text of negatives) {
      expect(detectWorkerBlocker(text), `unexpected blocker match for: ${text}`).toBeNull();
    }
  });
});

describe("runTaskPipeline false-done guard", () => {
  test("single-pass: worker exits with 0 commits + blocker text -> blocked (preserves redacted explanation, no cascade)", async () => {
    const blockerReport = `Задача заблокирована: отсутствует SQL DDL (token=${SECRET}). Приложите DDL таблицы. git status чистый.`;
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "text", text: blockerReport }]],
    });
    const notices: string[] = [];
    h.deps.notify = (text) => notices.push(text);
    const parent = makeTask(h.db, "single-pass");
    const child = createTask(
      h.db,
      { title: "Dependent wave step", body: "Runs after parent", projectSlug: "sample", workflow: "single-pass", dependsOn: [parent.id] },
      1001,
    );
    expect(child.status).toBe("todo");

    const outcome = await runTaskPipeline(h.deps, parent);

    expect(outcome).toEqual({ kind: "blocked", reason: "worker_reported_blocker" });
    const savedParent = getTask(h.db, parent.id)!;
    expect(savedParent.status).toBe("blocked");
    expect(savedParent.resultSummary).toContain("Задача заблокирована");
    expect(savedParent.resultSummary).toContain("Приложите DDL таблицы");
    expect(savedParent.resultSummary).not.toContain(SECRET);
    expect(savedParent.resultSummary).toContain("[REDACTED]");
    expect(savedParent.acpSessionId).not.toBeNull();
    // Session stays open for resume via `herald task unblock`.
    expect(h.runner.closedSessions).toHaveLength(0);
    // No false done notice and NO dependent cascade.
    expect(notices).toHaveLength(0);
    expect(getTask(h.db, child.id)!.status).toBe("todo");
    const eventKinds = listTaskEvents(h.db, parent.id).map((e) => e.kind);
    expect(eventKinds).toContain("blocked");
    expect(eventKinds).not.toContain("completed");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("gated: worker exits with 0 commits + blocker text -> blocked immediately before judge/push (no cascade)", async () => {
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "open_pull_request.sh",
      workerScripts: [[{ kind: "text", text: "Task is blocked: missing cross-repo SQL DDL. Please provide the table schema." }]],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    const notices: string[] = [];
    h.deps.notify = (text) => notices.push(text);
    const parent = makeTask(h.db, "gated");
    const child = createTask(
      h.db,
      { title: "Dependent gated step", body: "Runs after parent", projectSlug: "sample", workflow: "gated", dependsOn: [parent.id] },
      1001,
    );

    const outcome = await runTaskPipeline(h.deps, parent);

    expect(outcome).toEqual({ kind: "blocked", reason: "worker_reported_blocker" });
    expect(getTask(h.db, parent.id)!.status).toBe("blocked");
    expect(getTask(h.db, parent.id)!.resultSummary).toContain("missing cross-repo SQL DDL");
    // Judge, push, and finalizer were never invoked.
    expect(h.judge.prompts).toHaveLength(0);
    expect(h.pushCalls).toHaveLength(0);
    expect(h.finalizerCalls).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(getTask(h.db, child.id)!.status).toBe("todo");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("gated: worker reports blocker with 0 commits on follow-up round -> blocked without running next judge", async () => {
    const h = makeHarness({
      mode: "gated",
      maxJudgeRounds: 2,
      workerScripts: [
        [{ kind: "text", text: "Initial pass complete." }],
        [{ kind: "text", text: "Не могу выполнить правку: ошибка PTY при запуске тестов." }],
      ],
      judgeScripts: [
        [{ kind: "text", text: "Verdict: CHANGES_REQUESTED\n- please run tests and commit" }],
        [{ kind: "text", text: "Verdict: PASS" }],
      ],
    });
    const parent = makeTask(h.db, "gated");
    const child = createTask(
      h.db,
      { title: "Dependent after follow-up", body: "", projectSlug: "sample", workflow: "gated", dependsOn: [parent.id] },
      1001,
    );

    const outcome = await runTaskPipeline(h.deps, parent);

    expect(outcome).toEqual({ kind: "blocked", reason: "worker_reported_blocker" });
    expect(h.judge.prompts).toHaveLength(1);
    expect(h.pushCalls).toHaveLength(0);
    expect(getTask(h.db, parent.id)!.status).toBe("blocked");
    expect(getTask(h.db, parent.id)!.resultSummary).toContain("ошибка PTY");
    expect(getTask(h.db, child.id)!.status).toBe("todo");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("single-pass and gated: worker exits with 0 commits and uncommitted dirty files -> blocked (no push, no cascade)", async () => {
    for (const mode of ["single-pass", "gated"] as const) {
      let workerRunner: FakeRunner | undefined;
      const h = makeHarness({
        mode,
        workerScripts: [
          [
            {
              kind: "text",
              text: "Edited feature.txt and finished.",
              before: () => writeFileSync(join(workerRunner!.lastCwd, "feature.txt"), "uncommitted change\n"),
            },
          ],
        ],
        judgeScripts: mode === "gated" ? [[{ kind: "text", text: "Verdict: PASS" }]] : [],
      });
      workerRunner = h.runner;
      const parent = makeTask(h.db, mode);
      const child = createTask(
        h.db,
        { title: `Dependent (${mode})`, body: "", projectSlug: "sample", workflow: mode, dependsOn: [parent.id] },
        1001,
      );

      const outcome = await runTaskPipeline(h.deps, parent);

      expect(outcome.kind).toBe("blocked");
      expect(outcome.reason).toBe("uncommitted_changes");
      const saved = getTask(h.db, parent.id)!;
      expect(saved.status).toBe("blocked");
      expect(saved.resultSummary).toContain("feature.txt");
      expect(saved.resultSummary).toContain("Edited feature.txt and finished.");
      expect(h.pushCalls).toHaveLength(0);
      expect(h.finalizerCalls).toHaveLength(0);
      expect(getTask(h.db, child.id)!.status).toBe("todo");
    }
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("single-pass: worker exits with 0 commits and empty output -> blocked (no cascade)", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "text", text: "   \n  " }]],
    });
    const parent = makeTask(h.db, "single-pass");
    const child = createTask(
      h.db,
      { title: "Dependent on empty", body: "", projectSlug: "sample", workflow: "single-pass", dependsOn: [parent.id] },
      1001,
    );

    const outcome = await runTaskPipeline(h.deps, parent);

    expect(outcome).toEqual({ kind: "blocked", reason: "worker_empty_output" });
    expect(getTask(h.db, parent.id)!.status).toBe("blocked");
    expect(getTask(h.db, child.id)!.status).toBe("todo");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("legitimate read-only git repo task with 0 commits and no blocker text -> still done", async () => {
    const h = makeHarness({
      mode: "single-pass",
      workerScripts: [[{ kind: "text", text: "Audited auth middleware: found 2 minor issues. No code changes were made." }]],
    });
    const task = createTask(
      h.db,
      { title: "Read-only architecture audit", body: "Inspect auth middleware and summarize.", projectSlug: "sample", workflow: "single-pass" },
      1000,
    );

    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)!.status).toBe("done");
    expect(getTask(h.db, task.id)!.resultSummary).toContain("Audited auth middleware");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("legitimate --project general task with 0 commits -> still done (even when summarizing blockers)", async () => {
    const h = makeHarness({
      mode: "gated",
      workerScripts: [[{ kind: "text", text: "Daily digest: task t_999 is blocked on SQL DDL; please provide schema in ticket." }]],
    });
    const generalDir = mkdtempSync(join(tmpdir(), "herald-general-readonly-"));
    roots.push(generalDir);
    const task = createTask(
      h.db,
      { title: "Daily status digest", body: "Summarize current status", projectSlug: "general", workflow: "gated" },
      1000,
    );

    const outcome = await runTaskPipeline(
      {
        ...h.deps,
        workspaceKind: "none",
        project: {
          slug: "general",
          name: "General",
          paths: [generalDir],
          defaultBranch: "main",
          skillsRepo: "read",
        },
      },
      task,
    );

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, task.id)!.status).toBe("done");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("normal coding task with >= 1 commit -> done and promotes dependent task", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Implemented migration. Please confirm staging deployment once merged.",
            before: () => commitFile(workerRunner!.lastCwd, "migration.sql", "CREATE TABLE t (id INT);\n", "feat: add migration"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;
    const parent = makeTask(h.db, "gated");
    const child = createTask(
      h.db,
      { title: "Follow-up task", body: "", projectSlug: "sample", workflow: "gated", dependsOn: [parent.id] },
      1001,
    );

    const outcome = await runTaskPipeline(h.deps, parent);

    expect(outcome.kind).toBe("done");
    expect(getTask(h.db, parent.id)!.status).toBe("done");
    expect(h.pushCalls).toHaveLength(1);
    expect(getTask(h.db, child.id)!.status).toBe("ready");
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("non-git repo project path fails fast with actionable error before creating worktree or starting ACP session", async () => {
    const h = makeHarness({ mode: "gated", workerScripts: [] });
    const umbrellaDir = mkdtempSync(join(tmpdir(), "herald-umbrella-pets-"));
    roots.push(umbrellaDir);
    const task = createTask(
      h.db,
      { title: "Inspect umbrella repo", body: "", projectSlug: "pets", workflow: "gated" },
      1000,
    );

    const outcome = await runTaskPipeline(
      {
        ...h.deps,
        project: {
          slug: "pets",
          name: "Pets",
          paths: [umbrellaDir],
          defaultBranch: "main",
          skillsRepo: "read",
        },
      },
      task,
    );

    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toContain('Project "pets" path is not a git repository');
    expect(outcome.reason).toContain(umbrellaDir);
    expect(outcome.reason).toContain("--project general");
    expect(outcome.reason).not.toContain("exit 128");
    expect(getTask(h.db, task.id)!.status).toBe("failed");
    expect(existsSync(join(umbrellaDir, ".worktrees"))).toBe(false);
    expect(h.runner.startCalls).toHaveLength(0);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("configured repo project with empty paths fails fast with actionable error", async () => {
    const h = makeHarness({ mode: "gated", workerScripts: [] });
    const task = createTask(
      h.db,
      { title: "No paths task", body: "", projectSlug: "empty", workflow: "gated" },
      1000,
    );

    const outcome = await runTaskPipeline(
      {
        ...h.deps,
        project: {
          slug: "empty",
          name: "Empty",
          paths: [],
          defaultBranch: "main",
          skillsRepo: "read",
        },
      },
      task,
    );

    expect(outcome.kind).toBe("failed");
    expect(outcome.reason).toContain('Project "empty" has no repository paths configured');
    expect(outcome.reason).toContain("--project general");
    expect(h.runner.startCalls).toHaveLength(0);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("auto-removes a stale clean done worktree holding defaultBranch before finalizer so landing succeeds", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "true",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Implemented feature cleanly.",
            before: () =>
              commitFile(workerRunner!.lastCwd, "landing.txt", "ready\n", "feat: ready to land"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    workerRunner = h.runner;

    // Detach main checkout and have a stale done task worktree hold `main`.
    const doneTask = createTask(h.db, { title: "Stale done", body: "", projectSlug: "sample", workflow: "single-pass" }, 900);
    const stalePath = join(h.repoPath, ".worktrees", doneTask.id);
    expect(Bun.spawnSync(["git", "checkout", "--detach", "main"], { cwd: h.repoPath }).exitCode).toBe(0);
    mkdirSync(join(h.repoPath, ".worktrees"), { recursive: true });
    expect(Bun.spawnSync(["git", "worktree", "add", stalePath, "main"], { cwd: h.repoPath }).exitCode).toBe(0);
    startTask(h.db, doneTask.id, { workspacePath: stalePath, branchName: "main", baseCommit: "HEAD" }, 901);
    completeTask(h.db, doneTask.id, "done", 902);

    const task = makeTask(h.db, "gated");
    const logs: string[] = [];
    const outcome = await runTaskPipeline({ ...h.deps, onLog: (m) => logs.push(m) }, task);

    expect(outcome.kind).toBe("done");
    expect(existsSync(stalePath)).toBe(false);
    expect(logs.some((line) => line.includes("Auto-removed stale clean worktree") && line.includes(doneTask.id))).toBe(true);
    const events = listTaskEvents(h.db, task.id);
    expect(events.some((ev) => ev.kind === "stale_worktree_cleaned")).toBe(true);
  }, PIPELINE_TEST_TIMEOUT_MS);

  test("preserves a dirty blocking worktree and reports its exact path when finalizer fails", async () => {
    let workerRunner: FakeRunner | undefined;
    const h = makeHarness({
      mode: "gated",
      finalizerCommand: "false",
      workerScripts: [
        [
          {
            kind: "text",
            text: "Implemented feature.",
            before: () =>
              commitFile(workerRunner!.lastCwd, "landing2.txt", "ready\n", "feat: ready to land"),
          },
        ],
      ],
      judgeScripts: [[{ kind: "text", text: "Verdict: PASS" }]],
    });
    h.deps.runFinalizer = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "fatal: 'main' is already used by worktree",
    });
    workerRunner = h.runner;

    // Detach main checkout and create a DIRTY done worktree holding `main`.
    const dirtyTask = createTask(h.db, { title: "Dirty done", body: "", projectSlug: "sample", workflow: "single-pass" }, 900);
    const dirtyPath = join(h.repoPath, ".worktrees", dirtyTask.id);
    expect(Bun.spawnSync(["git", "checkout", "--detach", "main"], { cwd: h.repoPath }).exitCode).toBe(0);
    mkdirSync(join(h.repoPath, ".worktrees"), { recursive: true });
    expect(Bun.spawnSync(["git", "worktree", "add", dirtyPath, "main"], { cwd: h.repoPath }).exitCode).toBe(0);
    writeFileSync(join(dirtyPath, "unsaved.txt"), "keep me\n");
    startTask(h.db, dirtyTask.id, { workspacePath: dirtyPath, branchName: "main", baseCommit: "HEAD" }, 901);
    completeTask(h.db, dirtyTask.id, "done", 902);

    const task = makeTask(h.db, "gated");
    const outcome = await runTaskPipeline(h.deps, task);

    expect(outcome.kind).toBe("blocked");
    expect(outcome.reason).toBe("finalizer_failed");
    // Dirty worktree is preserved untouched.
    expect(existsSync(dirtyPath)).toBe(true);
    expect(existsSync(join(dirtyPath, "unsaved.txt"))).toBe(true);
    // Blocked reason reports the exact conflicting worktree path and why it was preserved.
    const blocked = getTask(h.db, task.id)!;
    expect(blocked.resultSummary).toContain(dirtyTask.id);
    expect(blocked.resultSummary).toContain("dirty working tree");
  }, PIPELINE_TEST_TIMEOUT_MS);
});
