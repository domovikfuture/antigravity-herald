import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { getHubState, openDatabase, setHubState } from "../src/db";
import { appConfigSchema } from "../src/config";
import {
  appendMessage,
  blockTask,
  cancelWave,
  completeTask,
  countTasksStartedSince,
  createTask,
  createWaveTasks,
  failTask,
  finishTaskAttempt,
  getAnalyticsSnapshot,
  getLatestTaskSystemMessage,
  getTask,
  getWaveSummary,
  listMessagesSince,
  listRecentMessages,
  listTaskEvents,
  listTasks,
  listWaves,
  pickNextReadyTask,
  recordTaskAttemptStart,
  recoverInterruptedTasks,
  retryTask,
  scheduleQuotaRetry,
  setTaskPrUrl,
  startTask,
  unblockTask,
} from "../src/kanban/state";
import type { TaskWorkflow } from "../src/kanban/state";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The six content tables plus the two FTS5 indexes over `messages` and `tasks`
// and their shadow tables (chat-ops spec §8).
const EXPECTED_TABLES = [
  "approvals",
  "cron_state",
  "hub_state",
  "messages",
  "messages_fts",
  "messages_fts_config",
  "messages_fts_data",
  "messages_fts_docsize",
  "messages_fts_idx",
  "task_attempts",
  "task_events",
  "tasks",
  "tasks_fts",
  "tasks_fts_config",
  "tasks_fts_data",
  "tasks_fts_docsize",
  "tasks_fts_idx",
];

function tableNames(db: Database): string[] {
  const rows = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all();
  return rows.map((row) => row.name).filter((name) => !name.startsWith("sqlite_"));
}

function pragmaValue(db: Database, name: string): string | number | null {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get();
  if (!row) return null;
  const value = Object.values(row)[0];
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function makeTask(
  db: Database,
  title: string,
  now: number,
  overrides?: { projectSlug?: string; workflow?: TaskWorkflow; priority?: number; dependsOn?: string[] },
) {
  return createTask(
    db,
    {
      title,
      projectSlug: overrides?.projectSlug ?? "proj",
      workflow: overrides?.workflow ?? "single-pass",
      priority: overrides?.priority,
      dependsOn: overrides?.dependsOn,
    },
    now,
  );
}

// ---------------------------------------------------------------------------
// 1. Schema
// ---------------------------------------------------------------------------

describe("schema", () => {
  test("creates the six content tables, the FTS5 indexes and their shadow tables, and enables foreign keys", () => {
    const db = openDatabase(":memory:");
    expect(tableNames(db).sort()).toEqual(EXPECTED_TABLES);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    expect(pragmaValue(db, "user_version")).toBe(7);
    db.close();
  });

  test("file database uses WAL, reopens with idempotent migrations, and recovers tasks after restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-kanban-test-"));
    const dbPath = join(dir, "hub.sqlite");
    let db = openDatabase(dbPath);
    expect(pragmaValue(db, "journal_mode")).toBe("wal");
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    const userVersionBefore = pragmaValue(db, "user_version");
    const t = makeTask(db, "Durable", 500);
    db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [t.id]);
    db.close();

    db = openDatabase(dbPath);
    expect(pragmaValue(db, "user_version")).toBe(userVersionBefore);
    expect(tableNames(db).sort()).toEqual(EXPECTED_TABLES);
    expect(getTask(db, t.id)?.status).toBe("in_progress");
    const recovered = recoverInterruptedTasks(db, 600);
    expect(recovered.map((task) => task.id)).toEqual([t.id]);
    expect(recovered[0]?.status).toBe("ready");
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// 2. hub_state
// ---------------------------------------------------------------------------

describe("hub_state", () => {
  test("round-trips, overwrites, and deletes on null", () => {
    const db = openDatabase(":memory:");
    expect(getHubState(db, "active_acp_session_id")).toBeNull();
    setHubState(db, "active_acp_session_id", "sess-a");
    expect(getHubState(db, "active_acp_session_id")).toBe("sess-a");
    setHubState(db, "active_acp_session_id", "sess-b");
    expect(getHubState(db, "active_acp_session_id")).toBe("sess-b");
    setHubState(db, "active_acp_session_id", null);
    expect(getHubState(db, "active_acp_session_id")).toBeNull();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. Dependency promotion
// ---------------------------------------------------------------------------

describe("dependency promotion", () => {
  test("child stays todo until its parent completes, then becomes ready", () => {
    const db = openDatabase(":memory:");
    const parent = makeTask(db, "Parent", 100);
    const child = makeTask(db, "Child", 101, { dependsOn: [parent.id] });
    expect(parent.status).toBe("ready");
    expect(child.status).toBe("todo");
    expect(pickNextReadyTask(db, 102)?.id).toBe(parent.id);
    expect(pickNextReadyTask(db, 102)?.id).not.toBe(child.id);

    completeTask(db, parent.id, "parent summary", 110);
    const childAfter = getTask(db, child.id);
    expect(childAfter?.status).toBe("ready");
    expect(childAfter?.updatedAt).toBe(110);
    const promoted = listTaskEvents(db, child.id).find((event) => event.kind === "promoted");
    expect(promoted?.payload).toEqual({ dependencies: [parent.id], triggeredBy: parent.id });
    expect(pickNextReadyTask(db, 111)?.id).toBe(child.id);
    db.close();
  });

  test("child with two parents stays todo until both are done", () => {
    const db = openDatabase(":memory:");
    const p1 = makeTask(db, "P1", 100);
    const p2 = makeTask(db, "P2", 101);
    const child = makeTask(db, "Child", 102, { dependsOn: [p1.id, p2.id] });
    completeTask(db, p1.id, "one", 110);
    expect(getTask(db, child.id)?.status).toBe("todo");
    completeTask(db, p2.id, "two", 111);
    expect(getTask(db, child.id)?.status).toBe("ready");
    db.close();
  });

  test("failing a parent does not promote the child", () => {
    const db = openDatabase(":memory:");
    const parent = makeTask(db, "Parent", 100);
    const child = makeTask(db, "Child", 101, { dependsOn: [parent.id] });
    failTask(db, parent.id, "boom", 110);
    expect(getTask(db, parent.id)?.status).toBe("failed");
    expect(getTask(db, child.id)?.status).toBe("todo");
    expect(listTaskEvents(db, child.id).some((event) => event.kind === "promoted")).toBe(false);
    db.close();
  });

  test("createTask with unknown dependency id throws", () => {
    const db = openDatabase(":memory:");
    expect(() =>
      createTask(
        db,
        { title: "Orphan", projectSlug: "proj", workflow: "single-pass", dependsOn: ["t_deadbeefdead"] },
        100,
      ),
    ).toThrow("Unknown dependency task: t_deadbeefdead");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. Crash recovery
// ---------------------------------------------------------------------------

describe("recoverInterruptedTasks", () => {
  test("recovers waiting_approval task and cancels its pending approval", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Waiting", 100);
    db.run("UPDATE tasks SET status = 'waiting_approval' WHERE id = ?", [t.id]);
    db.run(
      "INSERT INTO approvals (id, task_id, preview, status, created_at) VALUES ('appr-1', ?, 'git push origin main', 'pending', 120)",
      [t.id],
    );

    const recovered = recoverInterruptedTasks(db, 300);
    expect(recovered.map((task) => task.id)).toEqual([t.id]);
    expect(recovered[0]?.status).toBe("ready");
    expect(recovered[0]?.retryAfter).toBeNull();
    const event = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "recovered");
    expect(event?.payload).toEqual({ from: "waiting_approval", reason: "recovered after daemon restart" });
    const approval = db
      .query<{ status: string; resolved_by: string | null }, [string]>("SELECT status, resolved_by FROM approvals WHERE id = ?")
      .get("appr-1");
    expect(approval?.status).toBe("cancelled");
    expect(approval?.resolved_by).toBe("system");
    db.close();
  });

  test("recovers in_progress task while keeping its acp_session_id", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Running", 100);
    db.run("UPDATE tasks SET status = 'in_progress', acp_session_id = 'sess-ipc' WHERE id = ?", [t.id]);
    const recovered = recoverInterruptedTasks(db, 300);
    expect(recovered.map((task) => task.id)).toEqual([t.id]);
    expect(recovered[0]?.status).toBe("ready");
    expect(recovered[0]?.acpSessionId).toBe("sess-ipc");
    db.close();
  });

  test("leaves done, blocked, and ready tasks untouched", () => {
    const db = openDatabase(":memory:");
    const doneTask = makeTask(db, "Done", 100);
    completeTask(db, doneTask.id, "ok", 110);
    const blockedTask = blockTask(db, makeTask(db, "Blocked", 120).id, "why?", null, 130);
    const readyTask = makeTask(db, "Ready", 140);
    const interrupted = makeTask(db, "Interrupted", 150);
    db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [interrupted.id]);

    const recovered = recoverInterruptedTasks(db, 300);
    expect(recovered.map((task) => task.title)).toEqual(["Interrupted"]);
    expect(getTask(db, doneTask.id)?.status).toBe("done");
    expect(getTask(db, blockedTask.id)?.status).toBe("blocked");
    expect(getTask(db, readyTask.id)?.status).toBe("ready");
    for (const task of [doneTask, blockedTask, readyTask]) {
      expect(listTaskEvents(db, task.id).some((event) => event.kind === "recovered")).toBe(false);
    }
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 5. Quota (429) backoff
// ---------------------------------------------------------------------------

describe("scheduleQuotaRetry", () => {
  test("schedules retry_after without touching fail_count or acp_session_id", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Quota victim", 100);
    db.run("UPDATE tasks SET fail_count = 2, acp_session_id = 'sess-q' WHERE id = ?", [t.id]);

    const retried = scheduleQuotaRetry(db, t.id, 900, 1000);
    expect(retried.status).toBe("ready");
    expect(retried.retryAfter).toBe(1900);
    expect(retried.failCount).toBe(2);
    expect(retried.acpSessionId).toBe("sess-q");
    expect(retried.updatedAt).toBe(1000);
    const event = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "quota_retry");
    expect(event?.payload).toEqual({ retryAfter: 1900, backoffSec: 900 });

    expect(pickNextReadyTask(db, 1500)).toBeNull();
    expect(pickNextReadyTask(db, 1899)).toBeNull();
    expect(pickNextReadyTask(db, 1900)?.id).toBe(t.id);
    db.close();
  });

  test("rejects invalid backoff values", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Backoff", 100);
    expect(() => scheduleQuotaRetry(db, t.id, -1, 100)).toThrow();
    expect(() => scheduleQuotaRetry(db, t.id, Number.NaN, 100)).toThrow();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 6. pickNextReadyTask ordering
// ---------------------------------------------------------------------------

describe("pickNextReadyTask", () => {
  test("returns null on an empty database", () => {
    const db = openDatabase(":memory:");
    expect(pickNextReadyTask(db, 100)).toBeNull();
    db.close();
  });

  test("orders by priority DESC, then created_at ASC, then id ASC", () => {
    const db = openDatabase(":memory:");
    const low = makeTask(db, "Low", 80, { priority: 1 });
    const mid = makeTask(db, "Mid", 90, { priority: 5 });
    const high = makeTask(db, "High", 100, { priority: 10 });
    expect(pickNextReadyTask(db, 200)?.id).toBe(high.id);
    completeTask(db, high.id, "done", 201);
    expect(pickNextReadyTask(db, 202)?.id).toBe(mid.id);
    completeTask(db, mid.id, "done", 203);
    expect(pickNextReadyTask(db, 204)?.id).toBe(low.id);
    db.close();
  });

  test("breaks priority and created_at ties by id ASC", () => {
    const db = openDatabase(":memory:");
    const second = makeTask(db, "Second", 100);
    const first = makeTask(db, "First", 100);
    const expected = [first.id, second.id].sort()[0];
    expect(pickNextReadyTask(db, 100)?.id).toBe(expected);
    db.close();
  });

  test("orders equal-priority tasks by created_at ASC", () => {
    const db = openDatabase(":memory:");
    const later = makeTask(db, "Later", 200);
    const earlier = makeTask(db, "Earlier", 100);
    expect(pickNextReadyTask(db, 300)?.id).toBe(earlier.id);
    completeTask(db, earlier.id, "done", 301);
    expect(pickNextReadyTask(db, 302)?.id).toBe(later.id);
    db.close();
  });

  test("ignores non-ready statuses and never mutates the picked row", () => {
    const db = openDatabase(":memory:");
    const todoParent = makeTask(db, "Parent", 100);
    makeTask(db, "Todo child", 101, { dependsOn: [todoParent.id] });
    failTask(db, todoParent.id, "skipped", 102); // parent leaves ready; child stays todo
    const inProgress = makeTask(db, "In progress", 103);
    db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [inProgress.id]);
    const done = makeTask(db, "Done", 103);
    completeTask(db, done.id, "ok", 104);
    const runnable = makeTask(db, "Runnable", 105);

    const before = getTask(db, runnable.id);
    const picked = pickNextReadyTask(db, 200);
    expect(picked?.id).toBe(runnable.id);
    const after = getTask(db, runnable.id);
    expect(before?.updatedAt).toBe(after?.updatedAt);
    expect(before?.status).toBe(after?.status);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 7. block / unblock
// ---------------------------------------------------------------------------

describe("blockTask and unblockTask", () => {
  test("blocks, keeps session id across re-block, and unblocks back to ready", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Ask user", 100);
    const blocked = blockTask(db, t.id, "Which branch?", "sess-1", 110);
    expect(blocked.status).toBe("blocked");
    expect(blocked.resultSummary).toBe("Which branch?");
    expect(blocked.acpSessionId).toBe("sess-1");
    const blockedEvent = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "blocked");
    expect(blockedEvent?.payload).toEqual({ question: "Which branch?", acpSessionId: "sess-1" });
    expect(
      listMessagesSince(db, 0).some((m) => m.taskId === t.id && m.role === "system" && m.content === "Which branch?"),
    ).toBe(true);

    const reBlocked = blockTask(db, t.id, "Again?", null, 120);
    expect(reBlocked.acpSessionId).toBe("sess-1");
    expect(reBlocked.retryAfter).toBeNull();

    const unblocked = unblockTask(db, t.id, "use main", "telegram", 130);
    expect(unblocked.status).toBe("ready");
    expect(unblocked.resultSummary).toBeNull();
    expect(unblocked.acpSessionId).toBe("sess-1");
    const unblockedEvent = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "unblocked");
    expect(unblockedEvent?.payload).toEqual({ answer: "use main", source: "telegram" });
    expect(
      listMessagesSince(db, 0).some(
        (m) => m.taskId === t.id && m.role === "user" && m.source === "telegram" && m.content === "use main",
      ),
    ).toBe(true);
    expect(pickNextReadyTask(db, 131)?.id).toBe(t.id);
    expect(() => unblockTask(db, t.id, "not blocked anymore", "cli", 140)).toThrow(
      `Task ${t.id} is ready and cannot be unblocked`,
    );
    db.close();
  });

  test("defaults the unblock message source to cli", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Default source", 100);
    blockTask(db, t.id, "q?", null, 110);
    unblockTask(db, t.id, "a!", undefined, 120);
    expect(
      listMessagesSince(db, 0).some((m) => m.taskId === t.id && m.role === "user" && m.source === "cli" && m.content === "a!"),
    ).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 8. Terminal guards
// ---------------------------------------------------------------------------

describe("transition guards", () => {
  test("terminal states reject further transitions", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Terminal", 100);
    completeTask(db, t.id, "first", 110);
    expect(() => completeTask(db, t.id, "second", 120)).toThrow(`Task ${t.id} is done and cannot be completed`);
    expect(() => failTask(db, t.id, "too late", 121)).toThrow(`Task ${t.id} is done and cannot fail`);
    expect(() => blockTask(db, t.id, "too late", null, 122)).toThrow(`Task ${t.id} is done and cannot be blocked`);

    const f = makeTask(db, "Failed", 130);
    failTask(db, f.id, "boom", 131);
    expect(() => scheduleQuotaRetry(db, f.id, 10, 140)).toThrow(`Task ${f.id} is failed and cannot be rescheduled`);
    db.close();
  });

  test("unknown task ids return null or throw", () => {
    const db = openDatabase(":memory:");
    expect(getTask(db, "t_missing000")).toBeNull();
    expect(() => completeTask(db, "t_missing000", "s", 1)).toThrow("Task not found: t_missing000");
    expect(() => failTask(db, "t_missing000", "e", 1)).toThrow("Task not found: t_missing000");
    expect(() => blockTask(db, "t_missing000", "q", null, 1)).toThrow("Task not found: t_missing000");
    expect(() => unblockTask(db, "t_missing000", "a", "cli", 1)).toThrow("Task not found: t_missing000");
    expect(() => scheduleQuotaRetry(db, "t_missing000", 10, 1)).toThrow("Task not found: t_missing000");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 9. failTask
// ---------------------------------------------------------------------------

describe("failTask", () => {
  test("marks failed, stores error, increments fail_count, sets completed_at", () => {
    const db = openDatabase(":memory:");
    const t = makeTask(db, "Will fail", 100);
    const failed = failTask(db, t.id, "worker crashed", 110);
    expect(failed.status).toBe("failed");
    expect(failed.errorText).toBe("worker crashed");
    expect(failed.failCount).toBe(1);
    expect(failed.completedAt).toBe(110);
    expect(failed.retryAfter).toBeNull();
    const event = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "failed");
    expect(event?.payload).toEqual({ errorText: "worker crashed" });
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 10. Messages
// ---------------------------------------------------------------------------

describe("messages", () => {
  test("appendMessage returns increasing ids and listMessagesSince slices correctly", () => {
    const db = openDatabase(":memory:");
    const m1 = appendMessage(db, { taskId: null, role: "user", source: "cli", content: "one" }, 10);
    const m2 = appendMessage(db, { taskId: null, role: "assistant", source: "system", content: "two" }, 20);
    const m3 = appendMessage(db, { taskId: "t_x", role: "user", source: "telegram", content: "three" }, 30);
    expect(m1.id).toBeLessThan(m2.id);
    expect(m2.id).toBeLessThan(m3.id);
    expect(m2.createdAt).toBe(20);
    expect(m3.taskId).toBe("t_x");

    expect(listMessagesSince(db, 0).map((m) => m.content)).toEqual(["one", "two", "three"]);
    expect(listMessagesSince(db, m2.id).map((m) => m.content)).toEqual(["three"]);
    expect(listMessagesSince(db, 0, 2).map((m) => m.content)).toEqual(["one", "two"]);
    expect(listMessagesSince(db, 0, 1).map((m) => m.content)).toEqual(["one"]);
    expect(() => listMessagesSince(db, 0, 0)).toThrow();
    expect(() => listMessagesSince(db, 0, 1.5)).toThrow();
    db.close();
  });

  test("listRecentMessages returns the newest N messages in ascending id order and validates limit", () => {
    const db = openDatabase(":memory:");
    expect(listRecentMessages(db, 3)).toEqual([]);
    for (let i = 1; i <= 5; i += 1) {
      appendMessage(db, { taskId: null, role: "assistant", source: "system", content: `m${i}` }, i * 10);
    }
    expect(listRecentMessages(db, 3).map((m) => m.content)).toEqual(["m3", "m4", "m5"]);
    expect(listRecentMessages(db).map((m) => m.content)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(() => listRecentMessages(db, 0)).toThrow();
    expect(() => listRecentMessages(db, -1)).toThrow();
    expect(() => listRecentMessages(db, 1.5)).toThrow();
    db.close();
  });

  test("getLatestTaskSystemMessage returns the latest system notice (system or legacy assistant) for a task", () => {
    const db = openDatabase(":memory:");
    const t1 = makeTask(db, "Task one", 100);
    const t2 = makeTask(db, "Task two", 101);
    expect(getLatestTaskSystemMessage(db, t1.id)).toBeNull();

    appendMessage(db, { taskId: t1.id, role: "assistant", source: "system", content: "first question" }, 110);
    appendMessage(db, { taskId: t1.id, role: "user", source: "cli", content: "user answer" }, 111);
    const second = appendMessage(db, { taskId: t1.id, role: "system", source: "system", content: "second question" }, 112);
    appendMessage(db, { taskId: t2.id, role: "system", source: "system", content: "other task" }, 113);

    expect(getLatestTaskSystemMessage(db, t1.id)).toEqual(second);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 11. listTasks filters and ordering
// ---------------------------------------------------------------------------

describe("listTasks", () => {
  test("filters by status and project_slug, ordered by priority DESC, created_at ASC", () => {
    const db = openDatabase(":memory:");
    const alphaHigh = makeTask(db, "alpha high", 100, { projectSlug: "alpha", priority: 5 });
    const betaTop = makeTask(db, "beta top", 90, { projectSlug: "beta", priority: 10 });
    const alphaLow = makeTask(db, "alpha low", 110, { projectSlug: "alpha", priority: 1 });

    expect(listTasks(db).map((task) => task.id)).toEqual([betaTop.id, alphaHigh.id, alphaLow.id]);
    expect(listTasks(db, { status: "ready" }).map((task) => task.id)).toEqual([betaTop.id, alphaHigh.id, alphaLow.id]);
    completeTask(db, alphaHigh.id, "done", 120);
    expect(listTasks(db, { status: "ready" }).map((task) => task.id)).toEqual([betaTop.id, alphaLow.id]);
    expect(listTasks(db, { status: "done" }).map((task) => task.id)).toEqual([alphaHigh.id]);
    expect(listTasks(db, { projectSlug: "alpha" }).map((task) => task.id)).toEqual([alphaHigh.id, alphaLow.id]);
    expect(listTasks(db, { status: "done", projectSlug: "alpha" }).map((task) => task.id)).toEqual([alphaHigh.id]);
    expect(listTasks(db, { projectSlug: "gamma" })).toEqual([]);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 12. createTask validation
// ---------------------------------------------------------------------------

describe("createTask validation", () => {
  test("trims title and applies defaults", () => {
    const db = openDatabase(":memory:");
    const t = createTask(db, { title: "  Trimmed  ", projectSlug: "proj", workflow: "gated" }, 100);
    expect(t.title).toBe("Trimmed");
    expect(t.body).toBe("");
    expect(t.priority).toBe(0);
    expect(t.status).toBe("ready");
    expect(t.dependsOn).toEqual([]);
    expect(t.id).toMatch(/^t_[0-9a-f]{12}$/);
    expect(t.createdAt).toBe(100);
    expect(t.updatedAt).toBe(100);
    const created = listTaskEvents(db, t.id).find((candidate) => candidate.kind === "created");
    expect(created?.payload).toEqual({ status: "ready", dependsOn: [], complexity: "normal" });
    db.close();
  });

  test("rejects empty title, bad workflow, and empty project slug", () => {
    const db = openDatabase(":memory:");
    expect(() => createTask(db, { title: "   ", projectSlug: "proj", workflow: "single-pass" }, 100)).toThrow();
    expect(() =>
      createTask(db, { title: "X", projectSlug: "proj", workflow: "waterfall" as TaskWorkflow }, 100),
    ).toThrow();
    expect(() => createTask(db, { title: "X", projectSlug: "", workflow: "gated" }, 100)).toThrow();
    db.close();
  });

  test("persists explicit branchName, includes it in created event, preserves it across retryTask, and rejects invalid/default branches", () => {
    const db = openDatabase(":memory:");
    const explicit = createTask(
      db,
      {
        title: "Ticket fix",
        projectSlug: "proj",
        workflow: "gated",
        branchName: "  PROJ-123_fix/auth-forms-method-post  ",
      },
      100,
    );
    expect(explicit.branchName).toBe("PROJ-123_fix/auth-forms-method-post");
    expect(getTask(db, explicit.id)?.branchName).toBe("PROJ-123_fix/auth-forms-method-post");
    const createdEv = listTaskEvents(db, explicit.id).find((e) => e.kind === "created");
    expect(createdEv?.payload).toEqual({
      status: "ready",
      dependsOn: [],
      complexity: "normal",
      branchName: "PROJ-123_fix/auth-forms-method-post",
    });

    // retryTask preserves the explicitly configured branchName.
    failTask(db, explicit.id, "flaky check", 110);
    const retried = retryTask(db, explicit.id, "cli", 120, "re-run tests");
    expect(retried.status).toBe("ready");
    expect(retried.branchName).toBe("PROJ-123_fix/auth-forms-method-post");

    // Omitting branchName leaves it null and omits it from the created payload.
    const implicit = createTask(db, { title: "Default branch", projectSlug: "proj", workflow: "gated" }, 130);
    expect(implicit.branchName).toBeNull();
    const implicitEv = listTaskEvents(db, implicit.id).find((e) => e.kind === "created");
    expect(implicitEv?.payload).toEqual({ status: "ready", dependsOn: [], complexity: "normal" });

    // Reject empty/blank and default-looking branch names.
    for (const bad of ["", "   ", "main", "master", "MAIN", "origin/main", "refs/heads/master"]) {
      expect(() =>
        createTask(db, { title: "Bad branch", projectSlug: "proj", workflow: "gated", branchName: bad }, 140),
      ).toThrow();
    }
    db.close();
  });

  test("dedupes dependsOn and starts todo tasks with dependencies", () => {
    const db = openDatabase(":memory:");
    const parent = makeTask(db, "Parent", 100);
    const child = createTask(
      db,
      { title: "Child", projectSlug: "proj", workflow: "single-pass", dependsOn: [parent.id, parent.id] },
      101,
    );
    expect(child.dependsOn).toEqual([parent.id]);
    expect(child.status).toBe("todo");
    const created = listTaskEvents(db, child.id).find((candidate) => candidate.kind === "created");
    expect(created?.payload).toEqual({ status: "todo", dependsOn: [parent.id], complexity: "normal" });
    db.close();
  });

  test("starts ready when every dependency is already done, todo while any is not", () => {
    const db = openDatabase(":memory:");
    const doneParent = makeTask(db, "Done parent", 100);
    completeTask(db, doneParent.id, "ok", 110);
    const child = makeTask(db, "Child", 120, { dependsOn: [doneParent.id] });
    expect(child.status).toBe("ready");
    expect(pickNextReadyTask(db, 121)?.id).toBe(child.id);
    expect(listTaskEvents(db, child.id).some((event) => event.kind === "promoted")).toBe(false);

    const openParent = makeTask(db, "Open parent", 130);
    const mixed = makeTask(db, "Mixed", 131, { dependsOn: [doneParent.id, openParent.id] });
    expect(mixed.status).toBe("todo");
    completeTask(db, openParent.id, "ok", 140);
    expect(getTask(db, mixed.id)?.status).toBe("ready");
    db.close();
  });

  test("retryTask with feedback appends feedback to body and records it in retried event", () => {
    const db = openDatabase(":memory:");
    const task = makeTask(db, "Needs retry", 100);
    completeTask(db, task.id, "first pass", 110);
    const retried = retryTask(db, task.id, "cli", 120, "Fix mobile padding");
    expect(retried.status).toBe("ready");
    expect(retried.body).toContain("---\nRetry feedback:\nFix mobile padding");
    const ev = listTaskEvents(db, task.id).find((e) => e.kind === "retried");
    expect(ev?.payload).toEqual({ from: "done", source: "cli", feedback: "Fix mobile padding" });
    db.close();
  });

  test("retryTask preserves a ~10 KB SQL DDL feedback intact in body and retried event", () => {
    const db = openDatabase(":memory:");
    const tables = Array.from({ length: 32 }, (_, idx) => {
      const n = String(idx).padStart(2, "0");
      return [
        `CREATE TABLE schema_tbl_${n} (`,
        `  id BIGSERIAL PRIMARY KEY,`,
        `  tenant_id UUID NOT NULL,`,
        `  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,`,
        `  note TEXT NOT NULL DEFAULT 'table_${n}_sentinel_end',`,
        `  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
        `);`,
        `CREATE INDEX idx_schema_tbl_${n}_tenant ON schema_tbl_${n}(tenant_id, created_at);`,
      ].join("\n");
    }).join("\n\n");
    const ddl = `-- Migration DDL header\n${tables}\n-- Final DDL sentinel`;
    expect(ddl.length).toBeGreaterThan(8_000);
    expect(ddl.length).toBeLessThan(16_000);

    const task = createTask(
      db,
      {
        title: "Apply DDL migration",
        body: "Original spec header\n" + "x".repeat(2_000),
        projectSlug: "repo",
        workflow: "gated",
      },
      100,
    );
    failTask(db, task.id, "missing schema", 110);
    const retried = retryTask(db, task.id, "cli", 120, ddl);

    expect(retried.body).toContain(`---\nRetry feedback:\n${ddl}`);
    const ev = listTaskEvents(db, task.id).find((e) => e.kind === "retried");
    expect(ev?.payload).toEqual({ from: "failed", source: "cli", feedback: ddl });
    db.close();
  });
});

describe("task waves (v0.7.0)", () => {
  test("creates a dependency DAG atomically, rejects cycles, tracks summary, and cancels wave", () => {
    const db = openDatabase(":memory:");
    try {
      expect(() =>
        createWaveTasks(db, "bad-cycle", [
          { key: "a", title: "A", projectSlug: "p", workflow: "single-pass", dependsOn: ["b"] },
          { key: "b", title: "B", projectSlug: "p", workflow: "single-pass", dependsOn: ["a"] },
        ]),
      ).toThrow("cycle");
      expect(listTasks(db)).toHaveLength(0);

      const created = createWaveTasks(
        db,
        "wave-1",
        [
          {
            key: "api",
            title: "Build API",
            projectSlug: "p",
            workflow: "single-pass",
            branchName: "PROJ-123_fix/auth-forms-method-post",
          },
          { key: "ui", title: "Build UI", projectSlug: "p", workflow: "single-pass", dependsOn: ["api"] },
        ],
        200,
      );
      expect(created).toHaveLength(2);
      const api = created.find((t) => t.title === "Build API")!;
      const ui = created.find((t) => t.title === "Build UI")!;
      expect(api.status).toBe("ready");
      expect(api.branchName).toBe("PROJ-123_fix/auth-forms-method-post");
      expect(ui.status).toBe("todo");
      expect(ui.branchName).toBeNull();
      expect(ui.dependsOn).toEqual([api.id]);

      // Rejecting a wave with an invalid/default branchName must be atomic (no rows added).
      expect(() =>
        createWaveTasks(db, "bad-branch-wave", [
          { key: "ok", title: "Valid", projectSlug: "p", workflow: "single-pass", branchName: "feat/custom-branch" },
          { key: "bad", title: "Bad", projectSlug: "p", workflow: "single-pass", branchName: "origin/main" },
        ]),
      ).toThrow(/default-looking/i);
      expect(listTasks(db, { waveId: "bad-branch-wave" })).toHaveLength(0);

      const s1 = getWaveSummary(db, "wave-1");
      expect(s1.total).toBe(2);
      expect(s1.finished).toBe(false);
      expect(listWaves(db)).toHaveLength(1);

      completeTask(db, api.id, "done", 210);
      expect(getTask(db, ui.id)?.status).toBe("ready");
      cancelWave(db, "wave-1", "cli", 220);
      const s2 = getWaveSummary(db, "wave-1");
      expect(s2.finished).toBe(true);
      expect(s2.counts.done).toBe(1);
      expect(s2.counts.cancelled).toBe(1);
    } finally {
      db.close();
    }
  });

  test("countTasksStartedSince counts only tasks started at or after sinceSec and validates maxTasksPerDay config", () => {
    expect(appConfigSchema.parse({}).runtime.maxTasksPerDay).toBe(0);
    expect(appConfigSchema.parse({ runtime: { maxTasksPerDay: 25 } }).runtime.maxTasksPerDay).toBe(25);
    expect(() => appConfigSchema.parse({ runtime: { maxTasksPerDay: -1 } })).toThrow();
    expect(() => appConfigSchema.parse({ runtime: { maxTasksPerDay: 1001 } })).toThrow();

    const db = openDatabase(":memory:");
    try {
      const oldTask = createTask(db, { projectSlug: "p", title: "Old", workflow: "single-pass" }, 50);
      startTask(db, oldTask.id, undefined, 90);
      const newTask = createTask(db, { projectSlug: "p", title: "New", workflow: "single-pass" }, 100);
      startTask(db, newTask.id, undefined, 100);
      createTask(db, { projectSlug: "p", title: "Queued", workflow: "single-pass" }, 150);

      expect(countTasksStartedSince(db, 100)).toBe(1);
      expect(countTasksStartedSince(db, 90)).toBe(2);
      expect(countTasksStartedSince(db, 101)).toBe(0);
    } finally {
      db.close();
    }
  });

  test("getAnalyticsSnapshot aggregates byProject and byModel telemetry", () => {
    const db = openDatabase(":memory:");
    try {
      const now = 1_800_000_000;
      const t1 = createTask(db, { projectSlug: "api", title: "A1", workflow: "gated" }, now - 200);
      startTask(db, t1.id, undefined, now - 180);
      setTaskPrUrl(db, t1.id, "https://github.com/example/api/pull/1", now - 100);
      completeTask(db, t1.id, "done", now - 60);

      const t2 = createTask(db, { projectSlug: "web", title: "W1", workflow: "gated" }, now - 150);
      startTask(db, t2.id, undefined, now - 140);
      failTask(db, t2.id, "boom", now - 80);

      const a1 = recordTaskAttemptStart(db, { taskId: t1.id, kind: "worker", attempt: 1, model: "coder-x", startedAt: now - 180 });
      finishTaskAttempt(db, a1, { finishedAt: now - 120, durationMs: 60_000, verdict: "ok", summary: "ok" });
      const a2 = recordTaskAttemptStart(db, { taskId: t1.id, kind: "judge", attempt: 1, model: "judge-y", startedAt: now - 120 });
      finishTaskAttempt(db, a2, { finishedAt: now - 90, durationMs: 30_000, verdict: "PASS", summary: "pass" });
      const a3 = recordTaskAttemptStart(db, { taskId: t2.id, kind: "worker", attempt: 1, model: "coder-x", startedAt: now - 140 });
      finishTaskAttempt(db, a3, { finishedAt: now - 100, durationMs: 40_000, verdict: "failed", summary: "boom" });

      const snap = getAnalyticsSnapshot(db, { days: 7, now });
      expect(snap.byProject).toEqual([
        { projectSlug: "api", done: 1, failed: 0, blocked: 0, prCount: 1, avgDurationSec: 120 },
        { projectSlug: "web", done: 0, failed: 1, blocked: 0, prCount: 0, avgDurationSec: null },
      ]);
      expect(snap.byModel).toEqual([
        { model: "coder-x", attempts: 2, okCount: 1, failCount: 1, avgDurationSec: 50 },
        { model: "judge-y", attempts: 1, okCount: 1, failCount: 0, avgDurationSec: 30 },
      ]);
    } finally {
      db.close();
    }
  });
});
