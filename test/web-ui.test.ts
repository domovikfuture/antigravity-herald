import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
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
  blockTask,
  completeTask,
  createApprovalRecord,
  createTask,
  failTask,
  listPendingApprovals,
  markWaitingApproval,
  resolveApprovalRecord,
  startTask,
  type TaskRecord,
  type TaskStatus,
} from "../src/kanban/state";
import { HubOrchestrator } from "../src/hub/orchestrator";
import {
  ALLOWED_TASK_STATUSES,
  startWsServer,
  type WsServerHandle,
  type WsServerMeta,
} from "../src/channels/ws-server";
import { renderWebUiHtml } from "../src/channels/web-ui";

// ---------------------------------------------------------------------------
// Offline fixtures
// ---------------------------------------------------------------------------

const TEST_TOKEN = "test-ui-token-abc+123/xyz=";

class MinimalFakeRunner implements AgentRunner {
  private sessionSeq = 0;
  private replyIndex = 0;

  constructor(private readonly replies: string[] = ["ok"]) {}

  async startSession(_opts: StartSessionOptions): Promise<StartSessionResult> {
    return {
      sessionId: `s_${this.sessionSeq++}`,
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
    _prompt: string | PromptBlock[],
    opts?: SendPromptOptions,
  ): Promise<AcpTurnResult> {
    const text = this.replies[this.replyIndex++] ?? "ok";
    opts?.onEvent?.({ type: "text_delta", sessionId, text });
    return { sessionId, stopReason: "end_turn", text, cancelled: false };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async close(): Promise<void> {}
}

function makeConfig(): AppConfig {
  return appConfigSchema.parse({
    profile: "ui-tests",
    projects: [
      { slug: "alpha", name: "Alpha App", paths: ["/tmp/alpha"], defaultBranch: "main" },
      { slug: "beta", name: "Beta Lib", paths: ["/tmp/beta"], defaultBranch: "develop" },
    ],
  });
}

function makeMeta(): WsServerMeta {
  return {
    profile: "ui-tests",
    version: "1.2.3",
    executionMode: "gated",
    models: {
      hub: "model-hub",
      worker: "model-worker",
      judge: "model-judge",
    },
    telegramEnabled: true,
    projects: [
      { slug: "alpha", name: "Alpha App", defaultBranch: "main" },
      { slug: "beta", name: "Beta Lib", defaultBranch: "develop" },
    ],
  };
}

function authHeaders(token = TEST_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function jsonHeaders(token = TEST_TOKEN): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

const activeServers: WsServerHandle[] = [];
const activeOrchestrators: HubOrchestrator[] = [];
const activeDbs: Database[] = [];

async function startFixture(options?: {
  meta?: WsServerMeta;
  omitMeta?: boolean;
  replies?: string[];
}): Promise<{
  db: Database;
  orch: HubOrchestrator;
  handle: WsServerHandle;
  base: string;
  getWakeCalls: () => number;
}> {
  const db = openDatabase(":memory:");
  activeDbs.push(db);
  const orch = new HubOrchestrator({
    db,
    config: makeConfig(),
    secrets: [],
    runnerFactory: () => new MinimalFakeRunner(options?.replies ?? ["live reply"]),
    cwd: "/tmp/herald-ui-tests",
    cliBinPath: "herald",
  });
  activeOrchestrators.push(orch);
  let wakeCalls = 0;
  const handle = await startWsServer({
    port: 0,
    token: TEST_TOKEN,
    orchestrator: orch,
    db,
    ...(options?.omitMeta ? {} : { meta: options?.meta ?? makeMeta() }),
    wakeDispatcher: () => {
      wakeCalls += 1;
    },
  });
  activeServers.push(handle);
  return {
    db,
    orch,
    handle,
    base: handle.url,
    getWakeCalls: () => wakeCalls,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (activeOrchestrators.length > 0) {
    await activeOrchestrators.pop()!.stop();
  }
  while (activeDbs.length > 0) {
    activeDbs.pop()!.close();
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Shared loopback REST & WS auth API", () => {
  test("ALLOWED_TASK_STATUSES includes all 8 Kanban statuses", () => {
    expect([...ALLOWED_TASK_STATUSES]).toEqual([
      "todo",
      "ready",
      "in_progress",
      "waiting_approval",
      "blocked",
      "done",
      "failed",
      "cancelled",
    ]);
  });

  test("GET /api/status enforces strict bearer auth and returns metadata, 8 counts, and pending approvals", async () => {
    const { db, base } = await startFixture();

    // Missing / wrong / query-param token must all fail on /api/*
    expect((await fetch(`${base}/api/status`)).status).toBe(401);
    expect((await fetch(`${base}/api/status`, { headers: authHeaders("wrong") })).status).toBe(401);
    expect((await fetch(`${base}/api/status?token=${encodeURIComponent(TEST_TOKEN)}`)).status).toBe(401);
    expect((await fetch(`${base}/api/status`, { method: "POST", headers: authHeaders() })).status).toBe(405);

    // Seed tasks across several statuses
    const tReady = createTask(db, { title: "Ready task", projectSlug: "alpha", workflow: "gated" });
    const tDone = createTask(db, { title: "Done task", projectSlug: "beta", workflow: "single-pass" });
    completeTask(db, tDone.id, "finished");
    const tTodo = createTask(db, {
      title: "Dependent task",
      projectSlug: "alpha",
      workflow: "gated",
      dependsOn: [tReady.id],
    });
    const tFailed = createTask(db, { title: "Failed task", projectSlug: "alpha", workflow: "gated" });
    failTask(db, tFailed.id, "boom");
    const tInProgress = createTask(db, { title: "Running task", projectSlug: "beta", workflow: "gated" });
    startTask(db, tInProgress.id);
    expect(tTodo.status).toBe("todo");

    // Seed approvals: only pending must be returned
    const pending1 = createApprovalRecord(db, { taskId: tInProgress.id, preview: "git push main" }, 100);
    const approved = createApprovalRecord(db, { taskId: null, preview: "old ok" }, 101);
    resolveApprovalRecord(db, approved.id, "approved", "cli", 102);
    const denied = createApprovalRecord(db, { taskId: null, preview: "old no" }, 103);
    resolveApprovalRecord(db, denied.id, "denied", "telegram", 104);
    const pending2 = createApprovalRecord(db, { taskId: null, preview: "DROP TABLE foo" }, 105);

    expect(listPendingApprovals(db).map((item) => item.id)).toEqual([pending1.id, pending2.id]);

    const res = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      profile: string;
      version: string;
      executionMode: string;
      models: { hub: string; worker: string; judge: string };
      telegramEnabled: boolean;
      projects: Array<{ slug: string; name: string; defaultBranch: string }>;
      counts: Record<TaskStatus, number>;
      pendingApprovals: Array<{ id: string; status: string }>;
    };

    expect(body.profile).toBe("ui-tests");
    expect(body.version).toBe("1.2.3");
    expect(body.executionMode).toBe("gated");
    expect(body.models).toEqual({
      hub: "model-hub",
      worker: "model-worker",
      judge: "model-judge",
    });
    expect(body.telegramEnabled).toBe(true);
    expect(body.projects).toEqual([
      { slug: "alpha", name: "Alpha App", defaultBranch: "main" },
      { slug: "beta", name: "Beta Lib", defaultBranch: "develop" },
    ]);
    expect(body.counts).toEqual({
      todo: 1,
      ready: 1,
      in_progress: 1,
      waiting_approval: 0,
      blocked: 0,
      done: 1,
      failed: 1,
      cancelled: 0,
    });
    expect(body.pendingApprovals.map((a) => a.id)).toEqual([pending1.id, pending2.id]);
    expect(body.pendingApprovals.every((a) => a.status === "pending")).toBe(true);
    expect((body as { mcpCount?: number }).mcpCount).toBe(0);
  });

  test("GET /api/status returns meta.mcpCount when provided and defaults to 0 when omitted", async () => {
    const withCount = await startFixture({ meta: { ...makeMeta(), mcpCount: 3 } });
    const res = await fetch(`${withCount.base}/api/status`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mcpCount: number };
    expect(body.mcpCount).toBe(3);

    const omitted = await startFixture({ omitMeta: true });
    const omittedRes = await fetch(`${omitted.base}/api/status`, { headers: authHeaders() });
    expect(omittedRes.status).toBe(200);
    const omittedBody = (await omittedRes.json()) as { mcpCount: number };
    expect(omittedBody.mcpCount).toBe(0);
  });

  test("GET /api/status still works when meta option is omitted", async () => {
    const { base } = await startFixture({ omitMeta: true });
    const res = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      profile: string;
      counts: Record<TaskStatus, number>;
      pendingApprovals: unknown[];
      skillsCount: number;
      activeTasks: unknown[];
    };
    expect(typeof body.profile).toBe("string");
    expect(Object.keys(body.counts).sort()).toEqual([...ALLOWED_TASK_STATUSES].sort());
    expect(body.pendingApprovals).toEqual([]);
    expect(body.skillsCount).toBe(0);
    expect(body.activeTasks).toEqual([]);
  });

  test("GET /api/status returns skillsCount from meta callback and degrades to 0 when omitted or throwing", async () => {
    // Omitted callback -> 0
    const omitted = await startFixture({ meta: makeMeta() });
    const omittedBody = (await (await fetch(`${omitted.base}/api/status`, { headers: authHeaders() })).json()) as {
      skillsCount: number;
    };
    expect(omittedBody.skillsCount).toBe(0);

    // Working callback -> returned count (evaluated dynamically per request)
    let dynamicCount = 7;
    const provided = await startFixture({
      meta: { ...makeMeta(), getSkillsCount: () => dynamicCount },
    });
    const firstBody = (await (await fetch(`${provided.base}/api/status`, { headers: authHeaders() })).json()) as {
      skillsCount: number;
    };
    expect(firstBody.skillsCount).toBe(7);
    dynamicCount = 3;
    const secondBody = (await (await fetch(`${provided.base}/api/status`, { headers: authHeaders() })).json()) as {
      skillsCount: number;
    };
    expect(secondBody.skillsCount).toBe(3);

    // Throwing callback -> 0
    const throwing = await startFixture({
      meta: {
        ...makeMeta(),
        getSkillsCount: () => {
          throw new Error("catalog boom");
        },
      },
    });
    const throwingRes = await fetch(`${throwing.base}/api/status`, { headers: authHeaders() });
    expect(throwingRes.status).toBe(200);
    const throwingBody = (await throwingRes.json()) as { skillsCount: number };
    expect(throwingBody.skillsCount).toBe(0);
  });

  test("GET /api/status activeTasks includes only in_progress tasks sorted by startedAt asc (null last) then id asc", async () => {
    const { db, base } = await startFixture();

    const tReady = createTask(db, { title: "Ready", projectSlug: "alpha", workflow: "gated" });
    const tDone = createTask(db, { title: "Done", projectSlug: "alpha", workflow: "gated" });
    completeTask(db, tDone.id, "finished");
    const tBlocked = createTask(db, { title: "Blocked", projectSlug: "alpha", workflow: "gated" });
    blockTask(db, tBlocked.id, "Question?");
    const tWaiting = createTask(db, { title: "Waiting", projectSlug: "alpha", workflow: "gated" });
    startTask(db, tWaiting.id, undefined, 50);
    markWaitingApproval(db, tWaiting.id, 55);
    const tFailed = createTask(db, { title: "Failed", projectSlug: "alpha", workflow: "gated" });
    failTask(db, tFailed.id, "boom");
    const tTodo = createTask(db, {
      title: "Todo",
      projectSlug: "alpha",
      workflow: "gated",
      dependsOn: [tReady.id],
    });
    expect(tTodo.status).toBe("todo");

    // In-progress tasks with out-of-order startedAt, a tie, and null startedAt
    const tLate = createTask(db, { title: "Late", projectSlug: "beta", workflow: "gated" });
    startTask(db, tLate.id, undefined, 300);

    const tTieA = createTask(db, { title: "Tie A", projectSlug: "alpha", workflow: "gated" });
    startTask(db, tTieA.id, undefined, 100);
    const tTieB = createTask(db, { title: "Tie B", projectSlug: "beta", workflow: "gated" });
    startTask(db, tTieB.id, undefined, 100);

    const tNull = createTask(db, { title: "Null startedAt", projectSlug: "alpha", workflow: "gated" });
    startTask(db, tNull.id, undefined, 200);
    db.run("UPDATE tasks SET started_at = NULL WHERE id = ?", [tNull.id]);

    const tNull2 = createTask(db, { title: "Null startedAt 2", projectSlug: "beta", workflow: "gated" });
    startTask(db, tNull2.id, undefined, 200);
    db.run("UPDATE tasks SET started_at = NULL WHERE id = ?", [tNull2.id]);

    const res = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>;
    };

    const tieSorted = [
      { id: tTieA.id, title: "Tie A", projectSlug: "alpha", startedAt: 100 },
      { id: tTieB.id, title: "Tie B", projectSlug: "beta", startedAt: 100 },
    ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const nullSorted = [
      { id: tNull.id, title: "Null startedAt", projectSlug: "alpha", startedAt: null },
      { id: tNull2.id, title: "Null startedAt 2", projectSlug: "beta", startedAt: null },
    ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    expect(body.activeTasks).toEqual([
      ...tieSorted,
      { id: tLate.id, title: "Late", projectSlug: "beta", startedAt: 300 },
      ...nullSorted,
    ]);
    for (const item of body.activeTasks) {
      expect(Object.keys(item).sort()).toEqual(["id", "projectSlug", "startedAt", "title"]);
    }
  });

  test("GET /api/tasks returns all tasks, filters by status and project, and rejects invalid status", async () => {
    const { db, base } = await startFixture();

    expect((await fetch(`${base}/api/tasks`)).status).toBe(401);

    const aReady = createTask(db, { title: "Alpha ready", projectSlug: "alpha", workflow: "gated" });
    const aDone = createTask(db, { title: "Alpha done", projectSlug: "alpha", workflow: "gated" });
    completeTask(db, aDone.id, "ok");
    const bReady = createTask(db, { title: "Beta ready", projectSlug: "beta", workflow: "single-pass" });

    const allRes = await fetch(`${base}/api/tasks`, { headers: authHeaders() });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { tasks: TaskRecord[] };
    expect(allBody.tasks.map((t) => t.id).sort()).toEqual([aDone.id, aReady.id, bReady.id].sort());

    const byStatus = await fetch(`${base}/api/tasks?status=ready`, { headers: authHeaders() });
    expect(byStatus.status).toBe(200);
    expect(((await byStatus.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.id).sort()).toEqual(
      [aReady.id, bReady.id].sort(),
    );

    const byProject = await fetch(`${base}/api/tasks?project=alpha`, { headers: authHeaders() });
    expect(byProject.status).toBe(200);
    expect(((await byProject.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.id).sort()).toEqual(
      [aDone.id, aReady.id].sort(),
    );

    const combined = await fetch(`${base}/api/tasks?status=ready&project=beta`, { headers: authHeaders() });
    expect(combined.status).toBe(200);
    expect(((await combined.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.id)).toEqual([bReady.id]);

    const bogus = await fetch(`${base}/api/tasks?status=bogus`, { headers: authHeaders() });
    expect(bogus.status).toBe(400);
    expect(await bogus.json()).toEqual({ error: "invalid_status" });
  });

  test("POST /api/tasks creates a task, wakes dispatcher, and validates inputs strictly", async () => {
    const { db, base, getWakeCalls } = await startFixture();

    const dep = createTask(db, { title: "First", projectSlug: "alpha", workflow: "gated" });

    const createRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        title: "Second",
        body: "Do the follow-up",
        projectSlug: "beta",
        workflow: "single-pass",
        priority: 5,
        dependsOn: [dep.id],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task: TaskRecord };
    expect(created.task.title).toBe("Second");
    expect(created.task.body).toBe("Do the follow-up");
    expect(created.task.projectSlug).toBe("beta");
    expect(created.task.workflow).toBe("single-pass");
    expect(created.task.priority).toBe(5);
    expect(created.task.dependsOn).toEqual([dep.id]);
    expect(created.task.status).toBe("todo");
    expect(getWakeCalls()).toBe(1);

    // Defaults projectSlug and workflow when omitted
    const defaultRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Defaulted" }),
    });
    expect(defaultRes.status).toBe(201);
    const defaulted = (await defaultRes.json()) as { task: TaskRecord };
    expect(defaulted.task.projectSlug).toBe("alpha");
    expect(defaulted.task.workflow).toBe("gated");
    expect(defaulted.task.status).toBe("ready");
    expect(getWakeCalls()).toBe(2);

    // Reject empty title
    const emptyTitle = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "   ", projectSlug: "alpha" }),
    });
    expect(emptyTitle.status).toBe(400);

    // Reject unknown projectSlug when meta.projects is non-empty
    const unknownProject = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Task", projectSlug: "nope" }),
    });
    expect(unknownProject.status).toBe(400);
    expect(await unknownProject.json()).toEqual({ error: "unknown_project" });

    // Reject invalid workflow
    const badWorkflow = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Task", projectSlug: "alpha", workflow: "yolo" }),
    });
    expect(badWorkflow.status).toBe(400);

    // Strict integer check on priority
    for (const badPriority of [1.5, "3", null, true]) {
      const res = await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ title: "Task", projectSlug: "alpha", priority: badPriority }),
      });
      expect(res.status).toBe(400);
    }

    // Strict array-of-non-empty-strings check on dependsOn
    for (const badDepends of ["t_abc", [123], [""], ["   "], null]) {
      const res = await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ title: "Task", projectSlug: "alpha", dependsOn: badDepends }),
      });
      expect(res.status).toBe(400);
    }

    // Non-object JSON body
    const nullBody = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: "null",
    });
    expect(nullBody.status).toBe(400);

    // Unknown dependency task
    const unknownDep = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Task", projectSlug: "alpha", dependsOn: ["t_missing00000"] }),
    });
    expect(unknownDep.status).toBe(400);

    // Invalid attempts did not wake dispatcher
    expect(getWakeCalls()).toBe(2);
  });

  test("GET /api/tasks/:id returns task with events and 404 for unknown id", async () => {
    const { db, base } = await startFixture();

    const task = createTask(db, { title: "Inspect me", projectSlug: "alpha", workflow: "gated" });

    expect((await fetch(`${base}/api/tasks/${task.id}`)).status).toBe(401);
    expect((await fetch(`${base}/api/tasks/${task.id}`, { method: "DELETE", headers: authHeaders() })).status).toBe(405);

    const res = await fetch(`${base}/api/tasks/${task.id}`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: TaskRecord; events: Array<{ kind: string }> };
    expect(body.task.id).toBe(task.id);
    expect(body.events.some((event) => event.kind === "created")).toBe(true);

    const missing = await fetch(`${base}/api/tasks/t_doesnotexist`, { headers: authHeaders() });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  test("POST /api/tasks/:id/retry, /cancel, /unblock handle happy paths, 404s, and 400s", async () => {
    const { db, base, getWakeCalls } = await startFixture();

    // Missing ids return 404 on all three endpoints
    for (const action of ["retry", "cancel", "unblock"] as const) {
      const res = await fetch(`${base}/api/tasks/t_unknown/${action}`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify(action === "unblock" ? { answer: "go ahead" } : {}),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }

    // Retry happy path + wake
    const failed = createTask(db, { title: "Retry me", projectSlug: "alpha", workflow: "gated" });
    failTask(db, failed.id, "oops");
    const retryRes = await fetch(`${base}/api/tasks/${failed.id}/retry`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(retryRes.status).toBe(200);
    expect(((await retryRes.json()) as { task: TaskRecord }).task.status).toBe("ready");
    expect(getWakeCalls()).toBe(1);

    // Retry invalid transition (already ready) -> 400
    const badRetry = await fetch(`${base}/api/tasks/${failed.id}/retry`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(badRetry.status).toBe(400);
    expect(getWakeCalls()).toBe(1);

    // Cancel happy path (does not wake)
    const cancelRes = await fetch(`${base}/api/tasks/${failed.id}/cancel`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { task: TaskRecord }).task.status).toBe("cancelled");
    expect(getWakeCalls()).toBe(1);

    // Cancel invalid transition (already cancelled) -> 400
    const badCancel = await fetch(`${base}/api/tasks/${failed.id}/cancel`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(badCancel.status).toBe(400);

    // Unblock validation & happy path + wake
    const blocked = createTask(db, { title: "Blocked", projectSlug: "alpha", workflow: "gated" });
    blockTask(db, blocked.id, "Which branch?");

    for (const payload of [{}, { answer: "" }, { answer: "   " }, { answer: 42 }]) {
      const badUnblock = await fetch(`${base}/api/tasks/${blocked.id}/unblock`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      });
      expect(badUnblock.status).toBe(400);
    }
    expect(getWakeCalls()).toBe(1);

    const unblockRes = await fetch(`${base}/api/tasks/${blocked.id}/unblock`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ answer: "Use main" }),
    });
    expect(unblockRes.status).toBe(200);
    expect(((await unblockRes.json()) as { task: TaskRecord }).task.status).toBe("ready");
    expect(getWakeCalls()).toBe(2);

    // Unblock invalid transition (no longer blocked) -> 400
    const badUnblockState = await fetch(`${base}/api/tasks/${blocked.id}/unblock`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ answer: "Again" }),
    });
    expect(badUnblockState.status).toBe(400);
    expect(getWakeCalls()).toBe(2);

    // Auth & method checks on task action routes
    expect((await fetch(`${base}/api/tasks/${blocked.id}/retry`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/api/tasks/${blocked.id}/retry`, { method: "GET", headers: authHeaders() })).status).toBe(405);
  });

  test("GET /ws supports ?token= auth for live events and rejects wrong or missing token", async () => {
    const { base } = await startFixture({ replies: ["hello via query token"] });
    const wsBase = base.replace(/^http/, "ws");

    // Wrong query token -> 401
    const wrongRes = await fetch(`${base}/ws?token=wrong`);
    expect(wrongRes.status).toBe(401);

    // Missing token -> 401
    const missingRes = await fetch(`${base}/ws`);
    expect(missingRes.status).toBe(401);

    // Valid URL-encoded query token upgrades and streams assistant events
    const received: Array<{ type: string; event?: { type: string; text?: string; message?: { role: string; content: string } } }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(TEST_TOKEN)}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("timed out waiting for live assistant event"));
      }, 4000);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "message", content: "ping" }));
      });
      ws.addEventListener("message", (evt) => {
        const frame = JSON.parse(String(evt.data)) as (typeof received)[number];
        received.push(frame);
        if (frame.type === "event" && frame.event?.type === "turn_completed") {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("websocket error"));
      });
    });

    expect(received.some((frame) => frame.type === "event" && frame.event?.type === "turn_text_delta" && frame.event.text === "hello via query token")).toBe(true);
    expect(received.some((frame) => frame.type === "event" && frame.event?.type === "turn_completed" && frame.event.text === "hello via query token")).toBe(true);
  });

  test("GET /api/messages supports tail=1|true for newest rows while keeping after pagination unchanged", async () => {
    const { orch, base } = await startFixture();
    for (let i = 1; i <= 5; i += 1) {
      orch.postSystemMessage(`msg-${i}`, { media: false });
    }

    const tailNum = await fetch(`${base}/api/messages?tail=1&limit=3`, { headers: authHeaders() });
    expect(tailNum.status).toBe(200);
    const tailNumBody = (await tailNum.json()) as { messages: Array<{ content: string }> };
    expect(tailNumBody.messages.map((m) => m.content)).toEqual(["msg-3", "msg-4", "msg-5"]);

    const tailBool = await fetch(`${base}/api/messages?tail=true&limit=2`, { headers: authHeaders() });
    expect(tailBool.status).toBe(200);
    const tailBoolBody = (await tailBool.json()) as { messages: Array<{ content: string }> };
    expect(tailBoolBody.messages.map((m) => m.content)).toEqual(["msg-4", "msg-5"]);

    const oldest = await fetch(`${base}/api/messages?after=0&limit=3`, { headers: authHeaders() });
    expect(oldest.status).toBe(200);
    const oldestBody = (await oldest.json()) as { messages: Array<{ content: string }> };
    expect(oldestBody.messages.map((m) => m.content)).toEqual(["msg-1", "msg-2", "msg-3"]);

    const afterOverridesTail = await fetch(`${base}/api/messages?after=0&tail=1&limit=3`, { headers: authHeaders() });
    expect(afterOverridesTail.status).toBe(200);
    const afterOverridesBody = (await afterOverridesTail.json()) as { messages: Array<{ content: string }> };
    expect(afterOverridesBody.messages.map((m) => m.content)).toEqual(["msg-1", "msg-2", "msg-3"]);

    expect((await fetch(`${base}/api/messages?tail=1&limit=0`, { headers: authHeaders() })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Embedded Local Web UI tests
// ---------------------------------------------------------------------------

function extractInlineScript(html: string): string {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  expect(matches.length).toBe(1);
  return matches[0]![1]!;
}

describe("Embedded Local Web UI", () => {
  test("GET / serves self-contained HTML with strict security headers and no secrets or external assets", async () => {
    const { base } = await startFixture();

    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss:; img-src 'self' data: blob:; media-src 'self' blob:",
    );

    const html = await res.text();
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toBe(renderWebUiHtml());
    expect(html).not.toContain(TEST_TOKEN);
    expect(html).not.toContain("TELEGRAM_BOT_TOKEN");
    expect(html).not.toContain("https://cdn");
    expect(html).not.toContain("fonts.googleapis");
    expect(html).not.toMatch(/<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i);
  });

  test("non-GET methods on / return 405", async () => {
    const { base } = await startFixture();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${base}/`, { method });
      expect(res.status).toBe(405);
    }
    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifest = (await manifestRes.json()) as { short_name: string; display: string };
    expect(manifest.short_name).toBe("Herald");
    expect(manifest.display).toBe("standalone");

    const iconRes = await fetch(`${base}/icon.svg`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toContain("image/svg+xml");

    const swRes = await fetch(`${base}/sw.js`);
    expect(swRes.status).toBe(200);
    const swText = await swRes.text();
    expect(swText).toContain("/api/");
    expect(swText).not.toContain("caches.open");
  });

  test("embedded <script> has zero JavaScript syntax errors", () => {
    const html = renderWebUiHtml();
    const script = extractInlineScript(html);
    expect(() => new Function(script)).not.toThrow();
  });

  test("Web UI enforces hash-token scrub, sessionStorage auth, WS replay, and safe Markdown XSS protection", () => {
    const html = renderWebUiHtml();
    const script = extractInlineScript(html);

    // Auth & WS replay contract
    expect(script).toContain("#token=");
    expect(script).toContain("history.replaceState");
    expect(script).toContain("sessionStorage");
    expect(script).toContain("herald_token");
    expect(script).toContain("Authorization");
    expect(script).toContain("Bearer ");
    expect(script).toContain("/ws?token=");
    expect(script).toContain("&after=");
    expect(script).toContain("toolCallId");

    // Workspace controls
    for (const label of [
      "Split",
      "Chat",
      "Kanban",
      "Memory &amp; Skills",
      "Settings &amp; Cron",
      "Analytics &amp; Health",
      "In Progress",
      "Needs Attention",
      "Queue",
      "Finished",
      "Approve once",
      "Deny",
      "+ New task",
      "/new",
      "/stop",
      "/usage",
      "/tasks",
      "/skills",
      "/loop",
      "/search",
      "/model",
      "/help",
      "~/.herald/daemon.token",
      "voice-btn",
      "wave-dag-svg",
      "attempt-timeline",
    ]) {
      expect(html).toContain(label);
    }

    // Zero inline event handlers (onclick=, onerror=, etc.) in static markup
    const htmlWithoutScript = html.replace(/<script>[\s\S]*?<\/script>/g, "");
    expect(htmlWithoutScript).not.toMatch(/\son[a-z]+\s*=/i);

    // Workbench Light + Dark token twin and user rail styling
    for (const token of [
      "#f7f8fa",
      "#ffffff",
      "#0f1218",
      "#161b24",
      "#1b212c",
      "#2f6feb",
      "#4b8bff",
      "#1a7f37",
      "#3fb960",
      "#9a6700",
      "#d9a93f",
      "#d1242f",
      "#e5534b",
    ]) {
      expect(html.toLowerCase()).toContain(token);
    }
    expect(html).toContain("border-radius: 14px 14px 4px 14px");
    expect(html).not.toContain('label: "You"');
    expect(html).not.toContain('label: "Herald"');
    expect(html).not.toContain('label: "System"');
    expect(html).not.toContain(">Herald<");
    expect(html).not.toContain(">You<");
    expect(html).not.toContain("System:");

    // Top-bar compact telemetry strip and overview toggle
    expect(html).toContain('id="badge-skills"');
    expect(html).toContain('id="badge-worker"');
    expect(html).toContain('id="overview-toggle-btn"');
    expect(html).toContain('id="overview-slot"');
    expect(html).toContain('id="slash-popover"');
    expect(html).toMatch(/\.notice-main\s*>\s*div\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1;/);

    // waiting_approval must live in Needs Attention, not In Progress
    expect(script).toContain('statuses: ["in_progress"]');
    expect(script).toContain('statuses: ["blocked", "failed", "waiting_approval"]');

    // escapeHtml must appear and be called inside renderMarkdown before Markdown transforms
    expect(script).toContain("function escapeHtml(");
    const mdStart = script.indexOf("function renderMarkdown(");
    expect(mdStart).toBeGreaterThan(-1);
    const mdEnd = script.indexOf("// --- End Safe Markdown ---", mdStart);
    expect(mdEnd).toBeGreaterThan(mdStart);
    const mdBody = script.slice(mdStart, mdEnd);
    const escapeCallIndex = mdBody.indexOf("escapeHtml(");
    expect(escapeCallIndex).toBeGreaterThan(-1);
    expect(escapeCallIndex).toBeLessThan(mdBody.indexOf("<a "));

    // Execute the pure Markdown helpers directly against XSS payloads
    const helperStart = script.indexOf("function escapeHtml(");
    expect(helperStart).toBeGreaterThan(-1);
    const helpers = new Function(
      `${script.slice(helperStart, mdEnd)}\nreturn { escapeHtml, isSafeUrl, renderMarkdown };`,
    )() as {
      escapeHtml: (value: string) => string;
      isSafeUrl: (value: string) => boolean;
      renderMarkdown: (value: string) => string;
    };

    expect(helpers.escapeHtml(`<script>"a"&'b'</script>`)).toBe(
      "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;",
    );
    expect(helpers.isSafeUrl("https://example.com/a?x=1&amp;y=2")).toBe(true);
    expect(helpers.isSafeUrl("http://localhost:8080/ok")).toBe(true);
    expect(helpers.isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(helpers.isSafeUrl("data:text/html,<script>alert(1)</script>")).toBe(false);

    const rendered = helpers.renderMarkdown(
      [
        "# Title <b>raw</b>",
        "",
        "Hello <img src=x onerror=alert(1)> **bold** *italic* `<span>code</span>`",
        "",
        "[safe](https://example.com/docs?a=1&b=2) [evil](javascript:alert(1)) [data](data:text/html,hi)",
        "",
        "- item one",
        "- item two",
        "",
        "```js",
        "const x = '<script>alert(1)</script>';",
        "```",
      ].join("\n"),
    );

    expect(rendered).not.toContain("<script>");
    expect(rendered).not.toContain("<img ");
    expect(rendered).not.toContain("javascript:");
    expect(rendered).not.toContain("data:text/html");
    expect(rendered).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(rendered).toContain("&lt;b&gt;raw&lt;/b&gt;");
    expect(rendered).toContain("&lt;span&gt;code&lt;/span&gt;");
    expect(rendered).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(rendered).toContain('href="https://example.com/docs?a=1&amp;b=2"');
    expect(rendered).toContain("<strong>bold</strong>");
    expect(rendered).toContain("<em>italic</em>");
    expect(rendered).toContain("Copy");

    // Auto-linked URLs wrapped in angle brackets or quotes must strip trailing escaped entities
    const autoLinked = helpers.renderMarkdown(
      "Angle <https://example.com/a?x=1&y=2> double \"https://example.com/b\" single 'https://example.com/c'.",
    );
    expect(autoLinked).toContain(
      '&lt;<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://example.com/a?x=1&amp;y=2</a>&gt;',
    );
    expect(autoLinked).toContain(
      '&quot;<a href="https://example.com/b" target="_blank" rel="noopener noreferrer">https://example.com/b</a>&quot;',
    );
    expect(autoLinked).toContain(
      '&#39;<a href="https://example.com/c" target="_blank" rel="noopener noreferrer">https://example.com/c</a>&#39;.',
    );

    // Adjacent quoted/bracketed URLs must stay separate instead of merging into one href
    const adjacentQuoted = helpers.renderMarkdown('"https://a.com","https://b.com"');
    expect(adjacentQuoted).toBe(
      '<p>&quot;<a href="https://a.com" target="_blank" rel="noopener noreferrer">https://a.com</a>&quot;,&quot;<a href="https://b.com" target="_blank" rel="noopener noreferrer">https://b.com</a>&quot;</p>',
    );
    const adjacentBracketed = helpers.renderMarkdown("<https://a.com><https://b.com>");
    expect(adjacentBracketed).toBe(
      '<p>&lt;<a href="https://a.com" target="_blank" rel="noopener noreferrer">https://a.com</a>&gt;&lt;<a href="https://b.com" target="_blank" rel="noopener noreferrer">https://b.com</a>&gt;</p>',
    );

    // XSS-safe GitHub-style Markdown pipe tables inside scrollable wrapper
    const tableRendered = helpers.renderMarkdown(
      [
        "| Feature | Align | Risk |",
        "| --- | :---: | ---: |",
        "| **Bold** & `code` | [ok](https://example.com/a?x=1&y=2) | <script>alert(1)</script> |",
        "| *Ital* | <img src=x onerror=alert(1)> | [evil](javascript:alert(1)) |",
      ].join("\n"),
    );
    expect(tableRendered).toContain('<div class="table-wrap"><table><thead><tr>');
    expect(tableRendered).toContain("<th>Feature</th>");
    expect(tableRendered).toContain('class="align-center">Align</th>');
    expect(tableRendered).toContain('class="align-right">Risk</th>');
    expect(tableRendered).toContain("<strong>Bold</strong>");
    expect(tableRendered).toContain("<code>code</code>");
    expect(tableRendered).toContain("<em>Ital</em>");
    expect(tableRendered).toContain('href="https://example.com/a?x=1&amp;y=2"');
    expect(tableRendered).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(tableRendered).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(tableRendered).not.toContain("<script>");
    expect(tableRendered).not.toContain("<img ");
    expect(tableRendered).not.toContain("javascript:");
    expect(tableRendered).toContain("</tbody></table></div>");

    // Plain prose followed by --- must not be mis-parsed as a table
    const notTable = helpers.renderMarkdown("Heading line\n---");
    expect(notTable).not.toContain("<table");

    // Every initialization/reset site for ID dictionaries must use Object.create(null)
    const dictSites = [
      ...script.matchAll(/\b(seenMessageIds|messageTools|expandedTools|expandedToolGroups|toolIndex)\s*[:=]\s*([^,;\n}]+)/g),
    ];
    expect(dictSites.length).toBeGreaterThanOrEqual(11);
    for (const site of dictSites) {
      expect(site[2]!.trim()).toBe("Object.create(null)");
    }
  });

  test("Web UI runtime guards prevent lock/token-change races, reset state, and stream incrementally", async () => {
    const html = renderWebUiHtml();
    const script = extractInlineScript(html);

    const startMarker = 'var TOKEN_KEY = "herald_token";';
    const endMarker = "// Wire events";
    const startIdx = script.indexOf(startMarker);
    const endIdx = script.indexOf(endMarker, startIdx);
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const runtimeSlice = script.slice(startIdx, endIdx);

    interface MockElement {
      id: string;
      className: string;
      hidden: boolean;
      value: string;
      textContent: string;
      innerHTML: string;
      innerHTMLWrites: number;
      scrollHeight: number;
      scrollTop: number;
      clientHeight: number;
      children: MockElement[];
      parentNode: MockElement | null;
      appendChild(child: MockElement): MockElement;
      removeChild(child: MockElement): MockElement;
      querySelector(selector: string): MockElement | null;
      setAttribute(name: string, value: string): void;
      focus(): void;
      reset(): void;
    }

    function createRuntime(fetchImpl: (url: string) => Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>) {
      const elements = new Map<string, MockElement>();
      const registerElement = (el: MockElement): MockElement => {
        if (el.id) elements.set(el.id, el);
        return el;
      };
      const makeElement = (id = "", className = ""): MockElement => {
        let htmlContent = "";
        const el: MockElement = {
          id,
          className,
          hidden: false,
          value: "",
          textContent: "",
          innerHTMLWrites: 0,
          scrollHeight: 100,
          scrollTop: 100,
          clientHeight: 100,
          children: [],
          parentNode: null,
          get innerHTML() {
            return htmlContent;
          },
          set innerHTML(next: string) {
            el.innerHTMLWrites += 1;
            htmlContent = next;
          },
          appendChild(child: MockElement) {
            child.parentNode = el;
            el.children.push(child);
            registerElement(child);
            return child;
          },
          removeChild(child: MockElement) {
            const idx = el.children.indexOf(child);
            if (idx !== -1) el.children.splice(idx, 1);
            if (child.id && elements.get(child.id) === child) elements.delete(child.id);
            child.parentNode = null;
            return child;
          },
          querySelector(selector: string) {
            if (selector === ".empty-state") {
              return el.children.find((child) => child.className.split(/\s+/).includes("empty-state")) ?? null;
            }
            return null;
          },
          setAttribute() {},
          focus() {},
          reset() {},
        };
        return registerElement(el);
      };

      const getEl = (id: string): MockElement => {
        const existing = elements.get(id);
        if (existing) return existing;
        return makeElement(id);
      };

      let wsCalls = 0;
      let pollCalls = 0;
      let clearIntervalCalls = 0;
      let nextTimerId = 1;
      const store = new Map<string, string>();

      const mockDocument = {
        getElementById: (id: string) => elements.get(id) ?? (id === "streaming-bubble" ? null : getEl(id)),
        createElement: () => makeElement(),
        querySelectorAll: () => [],
      };
      const mockWindow = {
        location: { hash: "", protocol: "http:", host: "127.0.0.1:8787" },
      };
      const mockSessionStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      };
      class MockWebSocket {
        onopen: (() => void) | null = null;
        onmessage: ((ev: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          wsCalls += 1;
        }
        close() {}
      }

      const exports = new Function(
        "document",
        "window",
        "sessionStorage",
        "fetch",
        "WebSocket",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
        `${runtimeSlice}\nreturn { state, lockSession, connectWithToken, handleHubEvent };`,
      )(
        mockDocument,
        mockWindow,
        mockSessionStorage,
        fetchImpl,
        MockWebSocket,
        () => {
          pollCalls += 1;
          return nextTimerId++;
        },
        () => {
          clearIntervalCalls += 1;
        },
        () => nextTimerId++,
        () => {},
      ) as {
        state: {
          token: string;
          manualLock: boolean;
          messages: Array<{ id: number; role: string; source: string; content: string }>;
          streaming: { turnId: number; text: string; toolCalls: Array<{ toolCallId: string; status?: string }> } | null;
          activeTurnTrailing: Array<{ id: number; role: string; source: string; content: string }>;
          seenMessageIds: Record<string, boolean>;
          messageTools: Record<string, Array<{ toolCallId: string; status?: string }>>;
          expandedTools: Record<string, boolean>;
          projectFilter: string;
          pollTimer: number | null;
        };
        lockSession: (message?: string) => void;
        connectWithToken: (token: string) => Promise<boolean>;
        handleHubEvent: (event: Record<string, unknown>) => void;
      };

      return {
        ...exports,
        elements,
        getEl,
        makeElement,
        getWsCalls: () => wsCalls,
        getPollCalls: () => pollCalls,
        getClearIntervalCalls: () => clearIntervalCalls,
      };
    }

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    // 1a. lockSession() during refreshStatus() aborts connectWithToken before showApp/messages/WS/poll
    {
      let messagesCalls = 0;
      const statusGate = deferred<{ status: number; ok: boolean; json: () => Promise<unknown> }>();
      const rt = createRuntime((url) => {
        if (url === "/api/status") return statusGate.promise;
        if (url.startsWith("/api/messages")) messagesCalls += 1;
        return Promise.resolve({ status: 200, ok: true, json: async () => ({ messages: [], tasks: [] }) });
      });
      const pending = rt.connectWithToken("tok-1");
      rt.lockSession("locked early");
      statusGate.resolve({
        status: 200,
        ok: true,
        json: async () => ({ profile: "p", version: "1", executionMode: "gated", telegramEnabled: false, projects: [], pendingApprovals: [] }),
      });
      expect(await pending).toBe(false);
      expect(rt.getEl("app").hidden).toBe(true);
      expect(messagesCalls).toBe(0);
      expect(rt.getWsCalls()).toBe(0);
      expect(rt.getPollCalls()).toBe(0);
      expect(rt.state.pollTimer).toBeNull();
    }

    // 1b. lockSession() during Promise.all([loadAllMessages(), refreshTasks()]) aborts before WS/poll
    {
      const messagesEntered = deferred<void>();
      const messagesGate = deferred<{ status: number; ok: boolean; json: () => Promise<unknown> }>();
      const tasksGate = deferred<{ status: number; ok: boolean; json: () => Promise<unknown> }>();
      const rt = createRuntime((url) => {
        if (url === "/api/status") {
          return Promise.resolve({
            status: 200,
            ok: true,
            json: async () => ({ profile: "p", version: "1", executionMode: "gated", telegramEnabled: false, projects: [], pendingApprovals: [] }),
          });
        }
        if (url.startsWith("/api/messages")) {
          messagesEntered.resolve();
          return messagesGate.promise;
        }
        return tasksGate.promise;
      });
      const pending = rt.connectWithToken("tok-1");
      await messagesEntered.promise;
      rt.lockSession("locked mid-bootstrap");
      messagesGate.resolve({ status: 200, ok: true, json: async () => ({ messages: [] }) });
      tasksGate.resolve({ status: 200, ok: true, json: async () => ({ tasks: [] }) });
      expect(await pending).toBe(false);
      expect(rt.getWsCalls()).toBe(0);
      expect(rt.getPollCalls()).toBe(0);
      expect(rt.state.pollTimer).toBeNull();
    }

    // 1c. Token change during Promise.all([loadAllMessages(), refreshTasks()]) aborts before WS/poll
    {
      const messagesEntered = deferred<void>();
      const messagesGate = deferred<{ status: number; ok: boolean; json: () => Promise<unknown> }>();
      const tasksGate = deferred<{ status: number; ok: boolean; json: () => Promise<unknown> }>();
      const rt = createRuntime((url) => {
        if (url === "/api/status") {
          return Promise.resolve({
            status: 200,
            ok: true,
            json: async () => ({ profile: "p", version: "1", executionMode: "gated", telegramEnabled: false, projects: [], pendingApprovals: [] }),
          });
        }
        if (url.startsWith("/api/messages")) {
          messagesEntered.resolve();
          return messagesGate.promise;
        }
        return tasksGate.promise;
      });
      const pending = rt.connectWithToken("tok-1");
      await messagesEntered.promise;
      rt.state.token = "tok-2";
      messagesGate.resolve({ status: 200, ok: true, json: async () => ({ messages: [] }) });
      tasksGate.resolve({ status: 200, ok: true, json: async () => ({ tasks: [] }) });
      expect(await pending).toBe(false);
      expect(rt.getWsCalls()).toBe(0);
      expect(rt.getPollCalls()).toBe(0);
      expect(rt.state.pollTimer).toBeNull();
    }

    // 2. lockSession() resets null-prototype dictionaries and projectFilter
    {
      const rt = createRuntime(() => Promise.resolve({ status: 200, ok: true, json: async () => ({}) }));
      rt.state.token = "tok";
      rt.state.pollTimer = 99;
      rt.state.seenMessageIds[42] = true;
      rt.state.messageTools[42] = [{ toolCallId: "tc1" }];
      rt.state.expandedTools["tc1"] = true;
      rt.state.projectFilter = "alpha";

      rt.lockSession("bye");

      expect(rt.state.manualLock).toBe(true);
      expect(rt.state.token).toBe("");
      expect(rt.getClearIntervalCalls()).toBe(1);
      expect(Object.getPrototypeOf(rt.state.seenMessageIds)).toBeNull();
      expect(Object.getPrototypeOf(rt.state.messageTools)).toBeNull();
      expect(Object.getPrototypeOf(rt.state.expandedTools)).toBeNull();
      expect(Object.keys(rt.state.seenMessageIds)).toEqual([]);
      expect(Object.keys(rt.state.messageTools)).toEqual([]);
      expect(Object.keys(rt.state.expandedTools)).toEqual([]);
      expect(rt.state.projectFilter).toBe("all");
    }

    // 3. turn_started, turn_text_delta, and turn_tool_call update #streaming-bubble incrementally
    {
      const rt = createRuntime(() => Promise.resolve({ status: 200, ok: true, json: async () => ({}) }));
      const transcript = rt.getEl("transcript");
      const emptyState = rt.makeElement("", "empty-state");
      transcript.appendChild(emptyState);
      const chatStatus = rt.getEl("chat-status");

      rt.handleHubEvent({ type: "turn_started", turnId: 1 });
      expect(transcript.querySelector(".empty-state")).toBeNull();
      expect(transcript.innerHTMLWrites).toBe(0);
      expect(rt.elements.get("streaming-bubble")).toBeDefined();
      expect(chatStatus.textContent).toBe("Streaming reply...");

      // Reset with an existing older message node and verify it stays untouched
      const bubble0 = rt.elements.get("streaming-bubble")!;
      transcript.removeChild(bubble0);
      const olderMsg = rt.makeElement("msg-old", "msg msg-user");
      transcript.appendChild(olderMsg);
      transcript.innerHTMLWrites = 0;

      rt.handleHubEvent({ type: "turn_started", turnId: 2 });
      const bubble = rt.elements.get("streaming-bubble")!;
      expect(transcript.children[0]).toBe(olderMsg);
      expect(transcript.innerHTMLWrites).toBe(0);

      rt.handleHubEvent({ type: "turn_text_delta", turnId: 2, text: "hello " });
      expect(transcript.innerHTMLWrites).toBe(0);
      expect(bubble.innerHTML).toContain("hello ");

      rt.handleHubEvent({
        type: "turn_tool_call",
        turnId: 2,
        toolCall: { toolCallId: "tc-1", title: "read_file", status: "in_progress" },
      });
      expect(transcript.innerHTMLWrites).toBe(0);
      expect(chatStatus.textContent).toBe("Running 1 tool call(s)...");
      expect(bubble.innerHTML).toContain("read_file");
      expect(bubble.innerHTML).toContain("⠋");

      rt.handleHubEvent({ type: "turn_text_delta", turnId: 2, text: "world" });
      rt.handleHubEvent({
        type: "turn_tool_call",
        turnId: 2,
        toolCall: { toolCallId: "tc-1", title: "read_file", status: "completed" },
      });
      expect(transcript.innerHTMLWrites).toBe(0);
      expect(transcript.children[0]).toBe(olderMsg);
      expect(chatStatus.textContent).toBe("Streaming reply...");
      expect(bubble.innerHTML).toContain("hello world");
      expect(bubble.innerHTML).toContain("✓");
      expect(bubble.innerHTML.match(/data-tool-id="tc-1"/g)?.length).toBe(1);
    }

    // 4. Mid-turn assistant messages (Kanban notices) stay buffered until turn_completed
    {
      const rt = createRuntime(() => Promise.resolve({ status: 200, ok: true, json: async () => ({}) }));
      const transcript = rt.getEl("transcript");
      rt.handleHubEvent({ type: "turn_started", turnId: 10 });
      rt.handleHubEvent({ type: "turn_text_delta", turnId: 10, text: "part1" });
      rt.handleHubEvent({
        type: "turn_tool_call",
        turnId: 10,
        toolCall: { toolCallId: "tc-1", title: "run_tests", status: "in_progress" },
      });
      const bubble = rt.elements.get("streaming-bubble")!;
      transcript.innerHTMLWrites = 0;

      // Mid-turn Kanban lifecycle notice arrives with role:"assistant", source:"system"
      const notice = { id: 101, role: "assistant", source: "system", content: "▶ Task t_1 started", createdAt: 100 };
      rt.handleHubEvent({ type: "message", message: notice });
      // Duplicate of buffered notice must be ignored
      rt.handleHubEvent({ type: "message", message: notice });

      expect(rt.state.streaming).not.toBeNull();
      expect(rt.elements.get("streaming-bubble")).toBe(bubble);
      expect(rt.state.messages).toEqual([]);
      expect(rt.state.messageTools[101]).toBeUndefined();
      expect(transcript.innerHTMLWrites).toBe(0);

      // Stream continues into the same bubble
      rt.handleHubEvent({ type: "turn_text_delta", turnId: 10, text: " part2" });
      expect(rt.state.streaming).not.toBeNull();
      expect(bubble.innerHTML).toContain("part1 part2");
      expect(transcript.innerHTMLWrites).toBe(0);

      // Final reply arrives, followed by turn_completed
      const reply = { id: 102, role: "assistant", source: "system", content: "part1 part2", createdAt: 101 };
      rt.handleHubEvent({ type: "message", message: reply });
      expect(rt.state.streaming).not.toBeNull();

      rt.handleHubEvent({ type: "turn_completed", turnId: 10, text: "part1 part2", cancelled: false });
      expect(rt.state.streaming).toBeNull();
      expect(rt.state.activeTurnTrailing).toEqual([]);
      expect(rt.state.messages.map((m) => m.id)).toEqual([101, 102]);
      expect(rt.state.messageTools[101]).toBeUndefined();
      expect(rt.state.messageTools[102]?.map((tc) => ({ id: tc.toolCallId, status: tc.status }))).toEqual([
        { id: "tc-1", status: "completed" },
      ]);
      expect(transcript.innerHTMLWrites).toBe(1);
      expect(transcript.innerHTML).toContain("▶ Task t_1 started");
      expect(transcript.innerHTML).toContain("part1 part2");

      // Cancelled turn flushes buffered notice without attaching toolCalls
      rt.handleHubEvent({ type: "turn_started", turnId: 11 });
      rt.handleHubEvent({ type: "turn_text_delta", turnId: 11, text: "partial" });
      rt.handleHubEvent({
        type: "turn_tool_call",
        turnId: 11,
        toolCall: { toolCallId: "tc-2", title: "slow_cmd", status: "in_progress" },
      });
      rt.handleHubEvent({
        type: "message",
        message: { id: 103, role: "assistant", source: "system", content: "mid-cancel notice", createdAt: 102 },
      });
      rt.handleHubEvent({ type: "turn_completed", turnId: 11, text: "partial", cancelled: true });
      expect(rt.state.streaming).toBeNull();
      expect(rt.state.activeTurnTrailing).toEqual([]);
      expect(rt.state.messageTools[103]).toBeUndefined();
      expect(rt.state.messages.some((m) => m.id === 103)).toBe(true);
      expect(rt.state.messages.some((m) => m.content.includes("*Cancelled.*"))).toBe(true);

      // turn_error, stopped, and session_reset flush buffered notices and clear activeTurnTrailing
      rt.handleHubEvent({ type: "turn_started", turnId: 12 });
      rt.handleHubEvent({
        type: "message",
        message: { id: 104, role: "assistant", source: "system", content: "notice-before-error", createdAt: 103 },
      });
      rt.handleHubEvent({ type: "turn_error", turnId: 12, message: "boom" });
      expect(rt.state.streaming).toBeNull();
      expect(rt.state.activeTurnTrailing).toEqual([]);
      expect(rt.state.messages.some((m) => m.id === 104)).toBe(true);

      rt.handleHubEvent({ type: "turn_started", turnId: 13 });
      rt.handleHubEvent({
        type: "message",
        message: { id: 105, role: "assistant", source: "system", content: "notice-before-stop", createdAt: 104 },
      });
      rt.handleHubEvent({ type: "stopped", droppedQueued: 1 });
      expect(rt.state.streaming).toBeNull();
      expect(rt.state.activeTurnTrailing).toEqual([]);
      expect(rt.state.messages.some((m) => m.id === 105)).toBe(true);

      rt.handleHubEvent({ type: "turn_started", turnId: 14 });
      rt.handleHubEvent({
        type: "message",
        message: { id: 106, role: "assistant", source: "system", content: "notice-before-reset", createdAt: 105 },
      });
      rt.handleHubEvent({ type: "session_reset" });
      expect(rt.state.streaming).toBeNull();
      expect(rt.state.activeTurnTrailing).toEqual([]);
      expect(rt.state.messages.some((m) => m.id === 106)).toBe(true);

      // lockSession() clears activeTurnTrailing
      rt.handleHubEvent({ type: "turn_started", turnId: 15 });
      rt.handleHubEvent({
        type: "message",
        message: { id: 107, role: "assistant", source: "system", content: "discard-on-lock", createdAt: 106 },
      });
      rt.lockSession("locked");
      expect(rt.state.activeTurnTrailing).toEqual([]);
    }
  });

  test("Web UI v2 runtime supports notice classification, overview card, tool durations, /help popover, debounced sync, and live timers", async () => {
    const html = renderWebUiHtml();
    const script = extractInlineScript(html);

    const startMarker = 'var TOKEN_KEY = "herald_token";';
    const endMarker = "// Wire events";
    const startIdx = script.indexOf(startMarker);
    const endIdx = script.indexOf(endMarker, startIdx);
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const runtimeSlice = script.slice(startIdx, endIdx);

    interface MockEl {
      id: string;
      className: string;
      hidden: boolean;
      value: string;
      textContent: string;
      innerHTML: string;
      scrollHeight: number;
      scrollTop: number;
      clientHeight: number;
      children: MockEl[];
      parentNode: MockEl | null;
      appendChild(child: MockEl): MockEl;
      removeChild(child: MockEl): MockEl;
      querySelector(selector: string): MockEl | null;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      focus(): void;
      reset(): void;
      addEventListener(): void;
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (id = "", className = ""): MockEl => {
      const attrs = new Map<string, string>();
      const el: MockEl = {
        id,
        className,
        hidden: false,
        value: "",
        textContent: "",
        innerHTML: "",
        scrollHeight: 100,
        scrollTop: 100,
        clientHeight: 100,
        children: [],
        parentNode: null,
        appendChild(child: MockEl) {
          child.parentNode = el;
          el.children.push(child);
          if (child.id) elements.set(child.id, child);
          return child;
        },
        removeChild(child: MockEl) {
          const idx = el.children.indexOf(child);
          if (idx !== -1) el.children.splice(idx, 1);
          if (child.id && elements.get(child.id) === child) elements.delete(child.id);
          child.parentNode = null;
          return child;
        },
        querySelector() {
          return null;
        },
        setAttribute(name: string, value: string) {
          attrs.set(name, value);
        },
        getAttribute(name: string) {
          return attrs.get(name) ?? null;
        },
        focus() {},
        reset() {},
        addEventListener() {},
      };
      if (id) elements.set(id, el);
      return el;
    };
    const getEl = (id: string) => elements.get(id) ?? makeEl(id);

    const fetchCalls: string[] = [];
    const timeouts: Array<{ id: number; fn: () => void; delay: number; cleared: boolean }> = [];
    const intervals: Array<{ id: number; fn: () => void; delay: number; cleared: boolean }> = [];
    let nextTimerId = 1;
    let fakeNow = 1_700_000_000_000;
    const realDateNow = Date.now;
    Date.now = () => fakeNow;

    const timerEls: MockEl[] = [];
    const mockDocument = {
      getElementById: (id: string) => elements.get(id) ?? (id === "streaming-bubble" ? null : getEl(id)),
      createElement: () => makeEl(),
      querySelectorAll: (sel: string) => (sel === "[data-started-at]" ? timerEls : []),
    };
    const mockWindow = {
      location: { hash: "", protocol: "http:", host: "127.0.0.1:8787" },
    };
    const store = new Map<string, string>();
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    class MockWebSocket {
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      close() {}
    }
    const mockFetch = async (url: string) => {
      fetchCalls.push(url);
      if (url === "/api/status") {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            profile: "dev",
            version: "0.3.0",
            executionMode: "gated",
            models: { hub: "hub-m", worker: "worker-m", judge: "judge-m" },
            telegramEnabled: true,
            skillsCount: 4,
            mcpCount: 2,
            projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "main" }],
            activeTasks: [{ id: "t_run1", title: "Build UI", projectSlug: "alpha", startedAt: 1_700_000_000 - 125 }],
            pendingApprovals: [],
          }),
        };
      }
      if (url === "/api/usage" || url === "/api/usage?refresh=1") {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            fetchedAt: 1_700_000_000_000,
            entries: [
              {
                group: "Gemini Models",
                window: "Five Hour Limit Remaining",
                windowKind: "five_hour",
                remainingPercent: 60,
                resetAt: "2026-12-28T22:53:13Z",
              },
              {
                group: "Gemini Models",
                window: "Weekly Limit Remaining",
                windowKind: "weekly",
                remainingPercent: 55,
                resetAt: "2026-12-30T13:55:21Z",
              },
            ],
            raw: "Gemini Models\tFive Hour Limit Remaining\t60%\t2026-12-28T22:53:13Z",
          }),
        };
      }
      if (url === "/api/tasks") {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            tasks: [
              { id: "t_run1", title: "Build UI", projectSlug: "alpha", workflow: "gated", status: "in_progress", startedAt: 1_700_000_000 - 125, priority: 0, failCount: 0, createdAt: 1, updatedAt: 2 },
              { id: "t_wait1", title: "Needs OK", projectSlug: "alpha", workflow: "gated", status: "waiting_approval", startedAt: 1_700_000_000 - 60, priority: 0, failCount: 0, createdAt: 1, updatedAt: 2 },
            ],
          }),
        };
      }
      if (url.includes("/diff") && typeof diffFetchOverride === "function") {
        return diffFetchOverride(url);
      }
      return { status: 200, ok: true, json: async () => ({ messages: [] }) };
    };
    let diffFetchOverride: ((url: string) => Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>) | null = null;

    try {
      const api = new Function(
        "document",
        "window",
        "sessionStorage",
        "fetch",
        "WebSocket",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
        `${runtimeSlice}\nreturn { state, GROUPS, SLASH_COMMANDS, isSystemNotice, filterSlashCommands, formatDurationMs, formatElapsedSec, renderTranscript, renderKanban, renderHeader, renderOverview, renderApprovals, handleHubEvent, sendMessageText, updateLiveTimers, lockSession, parseDiffFilesSummary, formatDiffReviewFeedback, renderDiffLinesHtml, renderDiffSectionInnerHtml, renderActivitySectionInnerHtml, renderDrawer, updateDrawerActivityDom, recordTaskActivity, loadTaskDiff, closeDrawer };`,
      )(
        mockDocument,
        mockWindow,
        mockSessionStorage,
        mockFetch,
        MockWebSocket,
        (fn: () => void, delay: number) => {
          const rec = { id: nextTimerId++, fn, delay, cleared: false };
          intervals.push(rec);
          return rec.id;
        },
        (id: number) => {
          const found = intervals.find((r) => r.id === id);
          if (found) found.cleared = true;
        },
        (fn: () => void, delay: number) => {
          const rec = { id: nextTimerId++, fn, delay, cleared: false };
          timeouts.push(rec);
          return rec.id;
        },
        (id: number) => {
          const found = timeouts.find((r) => r.id === id);
          if (found) found.cleared = true;
        },
      ) as {
        state: {
          token: string;
          status: Record<string, unknown> | null;
          tasks: Array<Record<string, unknown>>;
          pendingApprovals: Array<Record<string, unknown>>;
          messages: Array<Record<string, unknown>>;
          messageTools: Record<string, Array<{ toolCallId: string; status?: string; startedAt?: number; endedAt?: number }>>;
          expandedToolGroups: Record<string, boolean>;
          expandedTools: Record<string, boolean>;
          tickTimer: number | null;
          boardSyncTimer: number | null;
          taskActivity: Record<string, Array<{ taskId: string; phase: string; kind: string; summary: string; timestamp: number }>>;
          drawerTaskId: string | null;
          drawerDetail: { task: Record<string, unknown>; events: unknown[]; activity: unknown[] } | null;
          drawerDiff: { loading: boolean; error: string | null; data: Record<string, unknown> | null } | null;
          chatFilter?: string;
          seenMessageIds: Record<number, boolean>;
          streaming: Record<string, unknown> | null;
        };
        GROUPS: Array<{ key: string; label: string; statuses: string[] }>;
        SLASH_COMMANDS: Array<{ cmd: string; description: string; clientOnly?: boolean }>;
        isSystemNotice: (msg: { taskId?: string | null; content: string }) => boolean;
        filterSlashCommands: (input: string) => Array<{ cmd: string; description: string }>;
        formatDurationMs: (ms: number) => string;
        formatElapsedSec: (startedAtSec: number, nowMs?: number) => string;
        renderTranscript: (forceScroll: boolean) => void;
        renderKanban: () => void;
        renderHeader: () => void;
        renderOverview: () => void;
        renderApprovals: () => void;
        handleHubEvent: (event: Record<string, unknown>) => void;
        sendMessageText: (text: string) => Promise<void>;
        updateLiveTimers: () => void;
        lockSession: (msg?: string) => void;
        parseDiffFilesSummary: (diffText: string) => Array<{ file: string; adds: number; dels: number; anchorId: string }>;
        formatDiffReviewFeedback: (
          comments: Array<{ file: string; line?: string; code?: string; comment: string }>,
          generalNote?: string,
        ) => string;
        renderDiffLinesHtml: (diffText: string, opts?: { interactive?: boolean }) => string;
        renderDiffSectionInnerHtml: (task: Record<string, unknown>) => string;
        renderActivitySectionInnerHtml: (taskId: string) => string;
        renderDrawer: () => void;
        updateDrawerActivityDom: (taskId: string) => void;
        recordTaskActivity: (activity: Record<string, unknown>) => void;
        loadTaskDiff: (taskId: string) => void;
        closeDrawer: () => void;
      };

      // 1. GROUPS puts waiting_approval in Needs Attention
      const inProg = api.GROUPS.find((g) => g.key === "in_progress");
      const attention = api.GROUPS.find((g) => g.key === "attention");
      expect(inProg?.statuses).toEqual(["in_progress"]);
      expect(attention?.statuses).toEqual(["blocked", "failed", "waiting_approval"]);

      // 2. isSystemNotice classification
      expect(api.isSystemNotice({ taskId: "t_1", content: "anything" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "▶ Task t_1 started" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "  ⏸ Task t_1 paused" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "Task t_1 done" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "Recovered 2 tasks" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "Quota exhausted until tomorrow" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "Turn failed: timeout" })).toBe(true);
      expect(api.isSystemNotice({ taskId: null, content: "Normal model reply" })).toBe(false);

      // 2b. Interactive diff review helpers
      const sampleDiff = [
        "diff --git a/src/oauth.ts b/src/oauth.ts",
        "index 111..222 100644",
        "--- a/src/oauth.ts",
        "+++ b/src/oauth.ts",
        "@@ -10,2 +10,3 @@ export function verify()",
        " const a = 1;",
        "-return a === b;",
        "+return timingSafeEqual(a, b);",
      ].join("\n");
      const summary = api.parseDiffFilesSummary(sampleDiff);
      expect(summary).toEqual([{ file: "src/oauth.ts", adds: 1, dels: 1, anchorId: "diff-file-0" }]);
      const interactiveHtml = api.renderDiffLinesHtml(sampleDiff, { interactive: true });
      expect(interactiveHtml).toContain("diff-files-bar");
      expect(interactiveHtml).toContain("src/oauth.ts");
      expect(interactiveHtml).toContain('data-diff-file="src/oauth.ts"');
      expect(interactiveHtml).toContain('data-diff-line="11"');
      const feedback = api.formatDiffReviewFeedback(
        [{ file: "src/oauth.ts", line: "11", code: "+return timingSafeEqual(a, b);", comment: "Guard empty buffers" }],
        "Also add a unit test.",
      );
      expect(feedback).toContain("Diff review comments:");
      expect(feedback).toContain("`src/oauth.ts:11`");
      expect(feedback).toContain("Guard empty buffers");
      expect(feedback).toContain("Also add a unit test.");

      // 3. Slash command catalog & client-side /help without POST /api/messages
      expect(api.SLASH_COMMANDS.map((c) => c.cmd)).toEqual([
        "/new",
        "/stop",
        "/usage",
        "/tasks",
        "/skills",
        "/loop",
        "/search",
        "/model",
        "/intake",
        "/help",
      ]);
      expect(api.filterSlashCommands("/s").map((c) => c.cmd)).toEqual(["/stop", "/skills", "/search"]);
      expect(api.filterSlashCommands("/tasks extra")).toEqual([]);
      expect(api.filterSlashCommands("hello")).toEqual([]);
      await api.sendMessageText("/help");
      expect(fetchCalls).toEqual([]);
      expect(api.state.messages.length).toBe(1);
      expect(String(api.state.messages[0]!.content)).toContain("/tasks");
      expect(String(api.state.messages[0]!.content)).toContain("/help");

      // 4. Transcript drops You/Herald/System labels; renders [telegram] only for telegram; compact notice chips
      api.state.messages = [
        { id: 1, role: "user", source: "cli", content: "hi there", createdAt: 100 },
        { id: 2, role: "user", source: "telegram", content: "from phone", createdAt: 101 },
        { id: 3, role: "system", source: "system", content: "▶ Task t_1 started", createdAt: 102 },
        { id: 4, role: "assistant", source: "system", content: "Here is the answer", createdAt: 103 },
        { id: 5, role: "system", source: "system", content: "⏱ Approval timed out (30s) for \"git push\" — request denied automatically.", createdAt: 104 },
      ];
      api.state.messageTools[4] = [
        { toolCallId: "t1", status: "completed", startedAt: 1000, endedAt: 1400 },
        { toolCallId: "t2", status: "completed", startedAt: 1400, endedAt: 2600 },
      ];
      api.state.expandedToolGroups["msg:4"] = true;
      api.renderTranscript(false);
      const txHtml = getEl("transcript").innerHTML;
      expect(txHtml).not.toContain(">You<");
      expect(txHtml).not.toContain(">Herald<");
      expect(txHtml).not.toContain("System:");
      expect(txHtml).toContain("msg-user");
      expect(txHtml.match(/\[telegram\]/g)?.length).toBe(1);
      expect(txHtml).toContain("notice-chip");
      expect(txHtml).toContain("notice-warn");
      expect(txHtml).toContain("Approval timed out");
      expect(txHtml).toContain("assistant-dot");
      expect(txHtml).toContain("◆");
      expect(txHtml).toContain("2 tool calls");
      expect(txHtml).toContain("1.6s");
      expect(txHtml).toContain("0.4s");
      expect(txHtml).toContain("1.2s");
      expect(txHtml).toContain('data-tool-group="msg:4" open');

      // Chat filter hides role:'system' notices; events filter shows only notices
      api.state.chatFilter = "chat";
      api.renderTranscript(false);
      const chatOnlyHtml = getEl("transcript").innerHTML;
      expect(chatOnlyHtml).toContain("Here is the answer");
      expect(chatOnlyHtml).not.toContain("▶ Task t_1 started");
      expect(chatOnlyHtml).not.toContain("Approval timed out");

      api.state.chatFilter = "events";
      api.renderTranscript(false);
      const eventsOnlyHtml = getEl("transcript").innerHTML;
      expect(eventsOnlyHtml).toContain("▶ Task t_1 started");
      expect(eventsOnlyHtml).toContain("Approval timed out");
      expect(eventsOnlyHtml).not.toContain("Here is the answer");
      api.state.chatFilter = "all";

      // Mid-turn role:'system' notice buffers during streaming and does not steal tool calls on empty turn_completed
      api.state.messages = [];
      api.state.seenMessageIds = Object.create(null);
      api.state.messageTools = Object.create(null);
      api.handleHubEvent({ type: "turn_started", turnId: 99 });
      api.handleHubEvent({
        type: "turn_tool_call",
        turnId: 99,
        toolCall: { toolCallId: "tc-timeout", title: "bash", status: "in_progress" },
      });
      api.handleHubEvent({
        type: "message",
        message: { id: 901, role: "system", source: "system", content: "⏱ Approval timed out (30s) for \"bash\" — request denied automatically.", createdAt: 200 },
      });
      expect(api.state.streaming).not.toBeNull();
      expect(api.state.messages).toEqual([]);
      api.handleHubEvent({ type: "turn_completed", turnId: 99, text: "", cancelled: false });
      expect(api.state.streaming).toBeNull();
      expect(api.state.messages.map((m) => m.id)).toEqual([901]);
      expect(api.state.messageTools[901]).toBeUndefined();
      expect(getEl("transcript").innerHTML).toContain("notice-chip");
      expect(getEl("transcript").innerHTML).not.toContain("msg-assistant");
      api.state.boardSyncTimer = null;

      // 5. Empty-state overview card shows telemetry + optional mcpCount only when > 0
      api.state.messages = [];
      api.state.status = {
        profile: "dev",
        version: "0.3.0",
        executionMode: "gated",
        models: { hub: "hub-m", worker: "worker-m", judge: "judge-m" },
        telegramEnabled: true,
        skillsCount: 4,
        mcpCount: 2,
        projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "main" }],
        activeTasks: [{ id: "t_run1", title: "Build UI", projectSlug: "alpha", startedAt: 1_700_000_000 - 125 }],
      };
      api.renderHeader();
      api.renderTranscript(false);
      const emptyHtml = getEl("transcript").innerHTML;
      expect(emptyHtml).toContain("hub-m");
      expect(emptyHtml).toContain("worker-m");
      expect(emptyHtml).toContain("4");
      expect(emptyHtml).toContain("alpha");
      expect(emptyHtml).toContain("Build UI");
      expect(emptyHtml).toContain("2m 05s");
      expect(emptyHtml).toContain("MCP");
      expect(getEl("badge-skills").textContent).toContain("4");
      expect(getEl("badge-worker").textContent).toContain("2m 05s");

      // mcpCount = 0 omits MCP row cleanly
      api.state.status = { ...api.state.status, mcpCount: 0 };
      api.renderTranscript(false);
      expect(getEl("transcript").innerHTML).not.toContain("MCP");

      // 6. Kanban puts waiting_approval in Needs Attention & renders ticking elapsed timer on in_progress
      api.state.tasks = [
        { id: "t_run1", title: "Build UI", projectSlug: "alpha", workflow: "gated", status: "in_progress", startedAt: 1_700_000_000 - 125, priority: 0 },
        { id: "t_wait1", title: "Needs OK", projectSlug: "alpha", workflow: "gated", status: "waiting_approval", startedAt: 1_700_000_000 - 60, priority: 0 },
      ];
      api.renderKanban();
      const boardHtml = getEl("kanban-board").innerHTML;
      const idxInProg = boardHtml.indexOf("In Progress");
      const idxAttention = boardHtml.indexOf("Needs Attention");
      const idxRun = boardHtml.indexOf("Build UI");
      const idxWait = boardHtml.indexOf("Needs OK");
      expect(idxRun).toBeGreaterThan(idxInProg);
      expect(idxRun).toBeLessThan(idxAttention);
      expect(idxWait).toBeGreaterThan(idxAttention);
      expect(boardHtml).toContain("2m 05s");

      // Live timer tick advances DOM node without full re-render
      const timerNode = makeEl("timer-1");
      timerNode.setAttribute("data-started-at", String(1_700_000_000 - 125));
      timerEls.push(timerNode);
      fakeNow += 5000;
      api.updateLiveTimers();
      expect(timerNode.textContent).toBe("2m 10s");

      // 7. Tool call durations tracked across streaming start -> finish and expandedToolGroups carries stream: -> msg:
      api.handleHubEvent({ type: "turn_started", turnId: 99 });
      fakeNow = 1_700_000_010_000;
      api.handleHubEvent({
        type: "turn_tool_call",
        turnId: 99,
        toolCall: { toolCallId: "tc-dur", title: "grep_code", status: "in_progress" },
      });
      fakeNow = 1_700_000_011_300;
      api.handleHubEvent({
        type: "turn_tool_call",
        turnId: 99,
        toolCall: { toolCallId: "tc-dur", title: "grep_code", status: "completed" },
      });
      expect(elements.get("streaming-bubble")?.innerHTML).toContain("1.3s");
      api.state.expandedToolGroups["stream:99"] = true;
      api.handleHubEvent({
        type: "message",
        message: { id: 777, role: "assistant", source: "system", content: "Done searching", createdAt: 199 },
      });
      api.handleHubEvent({ type: "turn_completed", turnId: 99, cancelled: false });
      expect(api.state.expandedToolGroups["msg:777"]).toBe(true);
      expect("stream:99" in api.state.expandedToolGroups).toBe(false);

      // Duration formatters match tui-theme.ts >= 1 hour format ("1h 05m")
      expect(api.formatDurationMs(3_900_000)).toBe("1h 05m");
      expect(api.formatElapsedSec(1_700_000_000 - 3900, 1_700_000_000_000)).toBe("1h 05m");

      // 8. Debounced instant WS board sync on task notices + clean lock teardown
      api.state.token = "tok-live";
      fetchCalls.length = 0;
      timeouts.length = 0;
      api.handleHubEvent({
        type: "message",
        message: { id: 501, role: "assistant", source: "system", taskId: "t_run1", content: "▶ Task t_run1 started", createdAt: 200 },
      });
      api.handleHubEvent({
        type: "message",
        message: { id: 502, role: "assistant", source: "system", taskId: "t_run1", content: "Task t_run1 progress", createdAt: 201 },
      });
      const activeSyncTimers = timeouts.filter((t) => !t.cleared);
      expect(activeSyncTimers.length).toBe(1);
      expect(activeSyncTimers[0]!.delay).toBe(150);
      activeSyncTimers[0]!.fn();
      await Promise.resolve();
      expect(fetchCalls).toContain("/api/tasks");
      expect(fetchCalls).toContain("/api/status");

      // approval_needed triggers debounced board sync so waiting_approval moves into Needs Attention immediately
      fetchCalls.length = 0;
      timeouts.length = 0;
      api.handleHubEvent({
        type: "approval_needed",
        approval: { id: "a_1", taskId: "t_run1", preview: "git push", createdAt: 210 },
      });
      expect(api.state.pendingApprovals.some((a) => a.id === "a_1")).toBe(true);
      const approvalSyncTimers = timeouts.filter((t) => !t.cleared && t.delay === 150);
      expect(approvalSyncTimers.length).toBe(1);
      approvalSyncTimers[0]!.fn();
      await Promise.resolve();
      expect(fetchCalls).toContain("/api/tasks");
      expect(fetchCalls).toContain("/api/status");

      // approval_resolved removes the pending card immediately and triggers debounced board sync
      api.state.pendingApprovals = [{ id: "a_1", taskId: "t_run1", preview: "git push", createdAt: 210 }];
      fetchCalls.length = 0;
      timeouts.length = 0;
      api.handleHubEvent({
        type: "approval_resolved",
        approvalId: "a_1",
        allowed: true,
        resolvedBy: "telegram",
        scope: "once",
        taskId: "t_run1",
      });
      expect(api.state.pendingApprovals.some((a) => a.id === "a_1")).toBe(false);
      const resolvedSyncTimers = timeouts.filter((t) => !t.cleared && t.delay === 150);
      expect(resolvedSyncTimers.length).toBe(1);
      resolvedSyncTimers[0]!.fn();
      await Promise.resolve();
      expect(fetchCalls).toContain("/api/tasks");
      expect(fetchCalls).toContain("/api/status");

      // turn_error clears stale expandedToolGroups["stream:<turnId>"]
      api.handleHubEvent({ type: "turn_started", turnId: 123 });
      api.state.expandedToolGroups["stream:123"] = true;
      api.handleHubEvent({ type: "turn_error", turnId: 123, message: "boom" });
      expect("stream:123" in api.state.expandedToolGroups).toBe(false);

      // session_reset and stopped also clear stale stream:<turnId> entries
      api.handleHubEvent({ type: "turn_started", turnId: 124 });
      api.state.expandedToolGroups["stream:124"] = true;
      api.handleHubEvent({ type: "session_reset" });
      expect("stream:124" in api.state.expandedToolGroups).toBe(false);

      api.handleHubEvent({ type: "turn_started", turnId: 125 });
      api.state.expandedToolGroups["stream:125"] = true;
      api.handleHubEvent({ type: "stopped", droppedQueued: 0 });
      expect("stream:125" in api.state.expandedToolGroups).toBe(false);

      // lockSession clears tickTimer and boardSyncTimer cleanly
      const tickRec = { id: nextTimerId++, fn: () => {}, delay: 1000, cleared: false };
      intervals.push(tickRec);
      api.state.tickTimer = tickRec.id;
      const syncRec = { id: nextTimerId++, fn: () => {}, delay: 150, cleared: false };
      timeouts.push(syncRec);
      api.state.boardSyncTimer = syncRec.id;
      api.lockSession("done");
      expect(tickRec.cleared).toBe(true);
      expect(syncRec.cleared).toBe(true);
      expect(api.state.tickTimer).toBeNull();
      expect(api.state.boardSyncTimer).toBeNull();
      expect(Object.getPrototypeOf(api.state.expandedToolGroups)).toBeNull();

      // 9. Live task activity ring cap (100), drawer activity update without touching unblock input, XSS-safe diff viewer, cancel button on active tasks
      api.state.taskActivity = Object.create(null);
      for (let i = 0; i < 110; i += 1) {
        api.handleHubEvent({
          type: "task_activity",
          activity: {
            taskId: "t_run1",
            phase: "worker",
            kind: "tool_call",
            summary: `tool_${i} <script>alert(1)</script>`,
            timestamp: 1000 + i,
          },
        });
      }
      expect(api.state.taskActivity.t_run1?.length).toBe(100);
      expect(api.state.taskActivity.t_run1?.[0]?.summary).toContain("tool_10");
      const activityHtml = api.renderActivitySectionInnerHtml("t_run1");
      expect(activityHtml).toContain("worker");
      expect(activityHtml).not.toContain("<script>");
      expect(activityHtml).toContain("&lt;script&gt;");

      api.state.drawerTaskId = "t_run1";
      api.state.drawerDetail = {
        task: {
          id: "t_run1",
          title: "Build UI",
          projectSlug: "alpha",
          workflow: "gated",
          status: "in_progress",
          priority: 0,
          failCount: 0,
          createdAt: 1,
          updatedAt: 2,
          workspacePath: "/tmp/wt",
          branchName: "herald/t_run1",
        },
        events: [],
        activity: [],
      };
      api.state.drawerDiff = {
        loading: false,
        error: null,
        data: {
          available: true,
          branch: "herald/t_run1",
          baseBranch: "main",
          diff: "@@ -1,2 +1,2 @@\n-old <img src=x onerror=alert(1)>\n+new <script>x()</script>",
          truncated: true,
          commits: ["abc123 feat: <b>escape</b>"],
          dirtyFiles: ["M dirty.ts"],
        },
      };
      const diffHtml = api.renderDiffSectionInnerHtml(api.state.drawerDetail.task);
      expect(diffHtml).toContain("diff-hunk");
      expect(diffHtml).toContain("diff-del");
      expect(diffHtml).toContain("diff-add");
      expect(diffHtml).toContain("truncated");
      expect(diffHtml).not.toContain("<script>");
      expect(diffHtml).not.toContain("<img src=x");
      expect(diffHtml).toContain("&lt;script&gt;");
      expect(diffHtml).toContain("&lt;b&gt;escape&lt;/b&gt;");

      api.renderDrawer();
      const drawerHtml = getEl("drawer-body").innerHTML;
      expect(drawerHtml).toContain('data-task-action="cancel"');
      expect(drawerHtml).toContain("drawer-activity-container");
      expect(drawerHtml).toContain("drawer-diff-container");
      // Updating activity DOM updates only #drawer-activity-container without re-rendering #drawer-body.
      const beforeBody = getEl("drawer-body").innerHTML;
      api.updateDrawerActivityDom("t_run1");
      expect(getEl("drawer-body").innerHTML).toBe(beforeBody);

      // Cancel button present for waiting_approval on Kanban board
      api.state.tasks = [
        { id: "t_run1", title: "Run", projectSlug: "alpha", workflow: "gated", status: "in_progress", startedAt: 100, priority: 0, failCount: 0, createdAt: 1, updatedAt: 2 },
        { id: "t_wait1", title: "Wait", projectSlug: "alpha", workflow: "gated", status: "waiting_approval", startedAt: 100, priority: 0, failCount: 0, createdAt: 1, updatedAt: 2 },
      ];
      api.renderKanban();
      const cancelBoardHtml = getEl("kanban-board").innerHTML;
      expect(cancelBoardHtml).toContain('data-task-action="cancel" data-task-id="t_run1"');
      expect(cancelBoardHtml).toContain('data-task-action="cancel" data-task-id="t_wait1"');

      // 10. renderDrawer merges detail.activity with fresher live WS events (dedup by ts+kind+phase+summary)
      api.state.taskActivity = Object.create(null);
      api.recordTaskActivity({ taskId: "t_merge", phase: "worker", kind: "tool_call", summary: "shared", timestamp: 100 });
      api.recordTaskActivity({ taskId: "t_merge", phase: "worker", kind: "tool_call", summary: "live_only", timestamp: 102 });
      api.state.drawerTaskId = "t_merge";
      api.state.drawerDetail = {
        task: {
          id: "t_merge",
          title: "Merge test",
          projectSlug: "alpha",
          workflow: "gated",
          status: "in_progress",
          priority: 0,
          failCount: 0,
          createdAt: 1,
          updatedAt: 2,
        },
        events: [],
        activity: [
          { taskId: "t_merge", phase: "worker", kind: "tool_call", summary: "shared", timestamp: 100 },
          { taskId: "t_merge", phase: "worktree", kind: "stage", summary: "db_only", timestamp: 99 },
        ],
      };
      api.renderDrawer();
      expect(api.state.taskActivity.t_merge?.map((e) => e.summary)).toEqual(["db_only", "shared", "live_only"]);

      // 11. recordTaskActivity evicts oldest task keys past 20 tasks
      api.state.taskActivity = Object.create(null);
      for (let t = 0; t < 25; t += 1) {
        api.recordTaskActivity({ taskId: `evict_${t}`, phase: "worker", kind: "stage", summary: `s_${t}`, timestamp: t });
      }
      expect(Object.keys(api.state.taskActivity).length).toBe(20);
      expect(api.state.taskActivity.evict_0).toBeUndefined();
      expect(api.state.taskActivity.evict_4).toBeUndefined();
      expect(api.state.taskActivity.evict_5).toBeDefined();
      expect(api.state.taskActivity.evict_24).toBeDefined();

      // 12. lockSession resets state.taskActivity
      api.lockSession("locked");
      expect(Object.keys(api.state.taskActivity).length).toBe(0);

      // 13. loadTaskDiff monotonic diffReqId guard drops stale out-of-order responses
      const deferreds: Array<(val: { status: number; ok: boolean; json: () => Promise<unknown> }) => void> = [];
      diffFetchOverride = () =>
        new Promise((resolve) => {
          deferreds.push(resolve);
        });
      api.state.token = "tok-diff";
      api.state.drawerTaskId = "t_diff";
      api.state.drawerDetail = {
        task: { id: "t_diff", title: "Diff", projectSlug: "alpha", workflow: "gated", status: "in_progress", workspacePath: "/tmp/wt" },
        events: [],
        activity: [],
      };
      api.loadTaskDiff("t_diff"); // req 1 (stale)
      api.loadTaskDiff("t_diff"); // req 2 (newer)
      expect(deferreds.length).toBe(2);
      deferreds[1]!({
        status: 200,
        ok: true,
        json: async () => ({ available: true, branch: "b", baseBranch: "main", diff: "+newer", truncated: false, commits: [], dirtyFiles: [] }),
      });
      await new Promise((r) => setTimeout(r, 0));
      deferreds[0]!({
        status: 200,
        ok: true,
        json: async () => ({ available: true, branch: "b", baseBranch: "main", diff: "+stale", truncated: false, commits: [], dirtyFiles: [] }),
      });
      await new Promise((r) => setTimeout(r, 0));
      expect((api.state.drawerDiff?.data as { diff?: string } | null)?.diff).toBe("+newer");
      // closeDrawer bumps diffReqId so late responses cannot mutate state
      api.loadTaskDiff("t_diff"); // req 3
      api.closeDrawer();
      api.state.drawerTaskId = "t_diff";
      deferreds[2]!({
        status: 200,
        ok: true,
        json: async () => ({ available: true, branch: "b", baseBranch: "main", diff: "+after-close", truncated: false, commits: [], dirtyFiles: [] }),
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(api.state.drawerDiff).toBeNull();
      diffFetchOverride = null;

      // 14. Scoped approval buttons + supervisorReason before preview + sessionOnly rule hiding Always allow
      api.state.pendingApprovals = [
        {
          id: "ap_scoped",
          taskId: "t_wait1",
          title: "mcp__docs__search",
          preview: "search",
          kind: "tool",
          reason: "MCP policy <script>alert(1)</script>",
          suggestedRule: { kind: "mcp_tool", key: "docs:<b>search</b>" },
          createdAt: 1,
        },
        {
          id: "ap_sup",
          taskId: "t_wait2",
          title: "run_shell_command",
          preview: "ssh root@192.0.2.10 'docker ps'",
          kind: "tool",
          supervisorReason: "Connects to prod host <192.0.2.10>",
          reason: "Escalated by hub (Connects to prod host <192.0.2.10>) · Remote/network command (ssh)",
          suggestedRule: { kind: "command_prefix", pattern: "^ssh", label: "ssh root@192.0.2.10", sessionOnly: true },
          createdAt: 2,
        },
        {
          id: "ap_hub",
          taskId: "",
          title: "bun test",
          preview: "bun test",
          kind: "tool",
          suggestedRule: { kind: "command_prefix", pattern: "^bun\\s+test", label: "bun test" },
          createdAt: 3,
        },
      ];
      api.renderApprovals();
      const approvalsHtml = getEl("approvals-bar").innerHTML;
      expect(approvalsHtml).toContain("Approve once");
      expect(approvalsHtml).toContain("Approve for this task");
      expect(approvalsHtml).toContain("Allow for session");
      expect(approvalsHtml).toContain("Always allow");
      expect(approvalsHtml).toContain('data-approval-scope="session"');
      expect(approvalsHtml).toContain('data-approval-scope="always"');
      expect(approvalsHtml).not.toContain("<script>");
      expect(approvalsHtml).toContain("&lt;script&gt;");
      expect(approvalsHtml).not.toContain("<b>search</b>");
      // Supervisor reason appears before the preview of ap_sup, and ap_sup has no Always allow button.
      const supIdx = approvalsHtml.indexOf("<strong>Supervisor:</strong> Connects to prod host &lt;192.0.2.10&gt;");
      const supPreviewIdx = approvalsHtml.indexOf("ssh root@192.0.2.10 &#39;docker ps&#39;");
      expect(supIdx).toBeGreaterThan(-1);
      expect(supPreviewIdx).toBeGreaterThan(supIdx);
      expect(approvalsHtml).not.toContain('data-approval-id="ap_sup" data-approval-allow="1" data-approval-scope="always"');

      // 15. /usage fetches cached GET /api/usage (instant SWR); /usage refresh forces ?refresh=1
      fetchCalls.length = 0;
      api.state.messages = [];
      await api.sendMessageText("/usage");
      expect(fetchCalls).toEqual(["/api/usage"]);
      const usageHtml = getEl("transcript").innerHTML;
      expect(usageHtml).toContain("quota-card");
      expect(usageHtml).toContain("Antigravity Quota");
      expect(usageHtml).toContain("Gemini Models");
      expect(usageHtml).toContain("60%");
      expect(usageHtml).toContain("55%");
      fetchCalls.length = 0;
      await api.sendMessageText("/usage refresh");
      expect(fetchCalls).toEqual(["/api/usage?refresh=1"]);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("Web UI v3 workbench: clean markup, theme toggle, section tabs, ⌘K palette, and staged attachments", async () => {
    const html = renderWebUiHtml();
    // Regression: never leak raw \uXXXX escapes into rendered HTML/CSS markup
    // (Bun's String.raw transpiler emits literal \uXXXX for non-ASCII chars).
    const beforeScript = html.slice(0, html.indexOf("<script"));
    expect(beforeScript).not.toMatch(/\\u[0-9a-fA-F]{4}/);
    expect(html).not.toMatch(/\\u\{[0-9a-fA-F]+\}/);
    // Strict CSP hygiene: no inline event handler attributes in HTML shell
    const bodyHtml = html.slice(html.indexOf("<body"), html.indexOf("<script"));
    expect(bodyHtml).not.toMatch(/\son[a-z]+\s*=/i);
    // Required Workbench v3 sections & modals
    expect(bodyHtml).toContain('data-section-tab="workspace"');
    expect(bodyHtml).toContain('data-section-tab="studio"');
    expect(bodyHtml).toContain('data-section-tab="settings"');
    expect(bodyHtml).toContain('data-section-tab="health"');
    expect(bodyHtml).toContain('id="palette-wrap"');
    expect(bodyHtml).toContain('id="lightbox"');
    expect(bodyHtml).toContain('id="staged-attachments"');
    expect(bodyHtml).toContain('id="theme-toggle-btn"');

    const script = extractInlineScript(html);
    const startMarker = 'var TOKEN_KEY = "herald_token";';
    const endMarker = "// Wire events";
    const startIdx = script.indexOf(startMarker);
    const endIdx = script.indexOf(endMarker, startIdx);
    const runtimeBody = script.slice(startIdx, endIdx);

    const els = new Map<string, any>();
    const makeEl = (id = "") => ({
      id,
      hidden: false,
      disabled: false,
      value: "",
      textContent: "",
      innerHTML: "",
      style: {} as Record<string, string>,
      attrs: {} as Record<string, string>,
      classList: {
        set: new Set<string>(),
        toggle(c: string, on?: boolean) {
          if (on === undefined) {
            if (this.set.has(c)) this.set.delete(c);
            else this.set.add(c);
          } else if (on) this.set.add(c);
          else this.set.delete(c);
        },
        add(c: string) { this.set.add(c); },
        remove(c: string) { this.set.delete(c); },
      },
      setAttribute(k: string, v: string) { this.attrs[k] = String(v); },
      getAttribute(k: string) { return this.attrs[k] ?? null; },
      removeAttribute(k: string) { delete this.attrs[k]; },
      focus() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    });
    const getEl = (id: string) => {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id)!;
    };
    const rootAttrs: Record<string, string> = {};
    const store: Record<string, string> = {};
    const fetchedPaths: string[] = [];

    const doc = {
      documentElement: {
        setAttribute(k: string, v: string) { rootAttrs[k] = v; },
        removeAttribute(k: string) { delete rootAttrs[k]; },
      },
      getElementById: getEl,
      querySelectorAll() { return []; },
      createElement() { return makeEl(); },
    };

    const factory = new Function(
      "document",
      "window",
      "fetch",
      "localStorage",
      "sessionStorage",
      "WebSocket",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      `${runtimeBody}\nreturn { state, applyTheme, setSection, paletteFlatItems, renderStagedAttachments, filterSlashCommands, parseLegacyUsageText, pushPromptHistory, lockSession };`,
    );

    const api = factory(
      doc,
      { location: { protocol: "http:", host: "127.0.0.1:47310" } },
      (url: string) => {
        fetchedPaths.push(url);
        return Promise.resolve({
          status: 200,
          ok: true,
          json: async () => ({
            soul: "# Soul",
            user: "# User",
            memory: "# Memory",
            projects: [],
            skills: [],
            ledger: [],
            config: { models: {}, executionMode: "gated", guardrails: { mode: "interactive", rules: [] }, mcp: { servers: {} } },
            availableModels: ["gemini-4-helium-medium"],
            entries: [],
            jobs: [],
            checks: [],
            files: [],
          }),
        });
      },
      {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
      },
      { getItem: () => null, setItem() {}, removeItem() {} },
      function MockWs() {},
      () => 1,
      () => {},
      () => 1,
      () => {},
    );

    // 1. Theme toggle updates data-theme + localStorage + button label
    api.applyTheme("light");
    expect(rootAttrs["data-theme"]).toBeUndefined();
    expect(store["herald_theme"]).toBe("light");
    expect(getEl("theme-toggle-btn").textContent).toBe("Dark");

    api.applyTheme("dark");
    expect(rootAttrs["data-theme"]).toBe("dark");
    expect(store["herald_theme"]).toBe("dark");
    expect(getEl("theme-toggle-btn").textContent).toBe("Light");

    // 2. Section navigation triggers the right Control Plane endpoints
    api.state.token = "tok-v3";
    fetchedPaths.length = 0;
    api.setSection("studio");
    expect(api.state.section).toBe("studio");
    expect(getEl("view-studio").hidden).toBe(false);
    expect(getEl("workspace").hidden).toBe(true);
    expect(fetchedPaths).toContain("/api/memory");
    expect(fetchedPaths).toContain("/api/skills");

    fetchedPaths.length = 0;
    api.setSection("settings");
    expect(fetchedPaths).toContain("/api/config");
    expect(fetchedPaths.some((p) => p.startsWith("/api/permissions/audit"))).toBe(true);
    expect(fetchedPaths).toContain("/api/cron");

    fetchedPaths.length = 0;
    api.setSection("health");
    expect(fetchedPaths).toContain("/api/doctor");
    expect(fetchedPaths.some((p) => p.startsWith("/api/logs"))).toBe(true);

    // 3. Command Palette filters quick actions and merges live search hits
    api.state.paletteQuery = "quota";
    api.state.paletteHits = [
      { kind: "tasks", id: "t_9", title: "Quota card", status: "done", excerpt: "Visual bar" },
      { kind: "facts", id: "memory.md", title: "memory.md", excerpt: "quota reset" },
    ];
    const items = api.paletteFlatItems();
    expect(items.some((i: any) => i.kind === "action" && i.title.includes("quota"))).toBe(true);
    expect(items.some((i: any) => i.kind === "task" && i.title === "Quota card")).toBe(true);
    expect(items.some((i: any) => i.kind === "fact" && i.title === "memory.md")).toBe(true);

    // 4. Staged attachments render thumbnails + clear on lockSession
    api.state.stagedAttachments = [
      { kind: "image", name: "screen.png", path: "/tmp/inbox/screen.png", bytes: 2048, mimeType: "image/png" },
    ];
    api.renderStagedAttachments();
    expect(getEl("staged-attachments").hidden).toBe(false);
    expect(getEl("staged-attachments").innerHTML).toContain("screen.png");
    expect(getEl("staged-attachments").innerHTML).toContain("/api/media?path=");

    api.lockSession("locked");
    expect(api.state.stagedAttachments).toEqual([]);

    // 5. Skill autocomplete from status.skills + prompt history + legacy usage parser
    api.state.status = {
      skills: [{ name: "morning-letter", description: "Use when writing morning plan", scope: "profile" }],
    };
    const skillHits = api.filterSlashCommands("/morn");
    expect(skillHits.length).toBe(1);
    expect(skillHits[0].cmd).toBe("/morning-letter");
    expect(skillHits[0].isSkill).toBe(true);

    const legacyParsed = api.parseLegacyUsageText(
      "Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-30T13:55:21Z\nGemini Models\tFive Hour Limit Remaining\t63%\t2026-12-28T22:53:13Z",
    );
    expect(legacyParsed?.entries?.length).toBe(2);
    expect(legacyParsed?.entries?.[0]?.remainingPercent).toBe(55);

    api.pushPromptHistory("hello world");
    api.pushPromptHistory("second prompt");
    expect(api.state.promptHistory).toEqual(["hello world", "second prompt"]);
    api.lockSession("locked");
    expect(api.state.promptHistory).toEqual([]);
    expect(api.state.unblockDrafts).toEqual({});

    // 6. Browser tab attention indicator + unblock draft preservation wiring
    expect(html).toContain("function syncDocumentTitle()");
    expect(html).toMatch(/(?:⚠|\\u26A0) \(/);
    expect(html).toContain("data-task-id");
    expect(html).toContain("refreshOpenTaskDrawer");
    expect(html).toContain("unblockDrafts");

    // 7. v0.6.0 controls: quotaFloorPct, task complexity, general project option, Mark done
    expect(html).toContain('id="setting-quota-floor"');
    expect(html).toContain('id="new-task-complexity"');
    expect(html).toContain("general (no repo)");
    expect(html).toContain('data-task-action="complete"');
    expect(html).toContain("Mark done");
    expect(html).toContain("badge-warn");

    // 8. v0.6.1 controls: desktop notify, chat noise filter, projects/worktreeSetup, retry feedback, Follow-up, update badge
    expect(html).toContain('id="setting-desktop-notify"');
    expect(html).toContain('id="chat-filter-seg"');
    expect(html).toContain('id="projects-list-wrap"');
    expect(html).toContain('id="add-project-form"');
    expect(html).toContain('id="retry-feedback-form"');
    expect(html).toContain('id="drawer-followup-btn"');
    expect(html).toContain('id="update-badge"');

    // 9. v0.7.0 controls: Auto-detect onboard, wave pill, /intake slash command
    expect(html).toContain("data-project-onboard");
    expect(html).toContain("wave:");
    expect(html).toContain('"/intake"');

    // 10. v0.8.0 controls: Wave progress bar, Cancel wave, + Add cron job & Delete
    expect(html).toContain('id="waves-bar"');
    expect(html).toContain("data-cancel-wave");
    expect(html).toContain('id="add-cron-form"');
    expect(html).toContain("data-cron-remove");

    // 11. v0.9.10 QA fixes: PWA meta tag, Settings loading guard, Voice input (STT) card
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes">');
    expect(html).toContain('id="settings-loading"');
    expect(html).toContain('id="settings-content"');
    expect(html).toContain('id="voice-form"');
    expect(html).toContain('id="setting-voice-language"');
    expect(html).toContain('id="setting-voice-model"');
    expect(html).toContain('id="setting-voice-prompt"');
    expect(html).toContain('id="voice-status-badge"');

    // 12. v0.13.0 controls: Webhook event-filter toggles
    expect(html).toContain('id="webhook-events-seg"');
    expect(html).toContain('data-webhook-event="done"');
    expect(html).toContain('data-webhook-event="failed"');
    expect(html).toContain('data-webhook-event="blocked"');
    expect(html).toContain('data-webhook-event="approval"');
    expect(html).toContain('data-webhook-event="wave"');

    // 13. v0.14.0 controls: Prevent system sleep segmented buttons
    expect(html).toContain('id="runtime-sleep-seg"');
    expect(html).toContain('id="runtime-sleep-badge"');
    expect(html).toContain('data-prevent-sleep="off"');
    expect(html).toContain('data-prevent-sleep="while-busy"');
    expect(html).toContain('data-prevent-sleep="always"');
  });
});
