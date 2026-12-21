// `agy-hub task retry <id>` / `agy-hub task cancel <id>` state transitions.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import {
  blockTask,
  cancelTask,
  completeTask,
  createApprovalRecord,
  createTask,
  failTask,
  getTask,
  getApprovalRecord,
  listTaskEvents,
  retryTask,
  startTask,
} from "../src/kanban/state";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-taskctl-"));
  tempDirs.push(dir);
  const db = openDatabase(join(dir, "hub.db"));
  return db;
}

function makeTask(db: ReturnType<typeof freshDb>, slug = "demo") {
  return createTask(db, { title: "t", projectSlug: slug, workflow: "single-pass" }, 1_000);
}

describe("retryTask", () => {
  test("failed -> ready, previous error/session/timestamps cleared, event logged", () => {
    const db = freshDb();
    const task = makeTask(db);
    startTask(db, task.id, { acpSessionId: "sess-1" }, 1_001);
    failTask(db, task.id, "boom", 1_002);
    const retried = retryTask(db, task.id, "cli", 2_000);
    expect(retried.status).toBe("ready");
    expect(retried.errorText).toBeNull();
    expect(retried.acpSessionId).toBeNull();
    expect(retried.startedAt).toBeNull();
    expect(retried.completedAt).toBeNull();
    expect(retried.failCount).toBe(1);
    const events = listTaskEvents(db, task.id).map((event) => event.kind);
    expect(events).toContain("retried");
    expect(events.at(-1)).toBe("retried");
    const retriedEvent = listTaskEvents(db, task.id).at(-1)!;
    expect(retriedEvent.payload).toEqual({ from: "failed", source: "cli" });
    db.close();
  });

  test("cancelled, done and blocked tasks can be retried; active ones cannot", () => {
    const db = freshDb();
    const cancelled = makeTask(db);
    cancelTask(db, cancelled.id);
    expect(retryTask(db, cancelled.id).status).toBe("ready");

    const done = makeTask(db);
    startTask(db, done.id);
    completeTask(db, done.id, "ok");
    const redone = retryTask(db, done.id);
    expect(redone.status).toBe("ready");
    expect(redone.resultSummary).toBeNull();
    expect(redone.completedAt).toBeNull();

    const blocked = makeTask(db);
    startTask(db, blocked.id, { acpSessionId: "s" });
    blockTask(db, blocked.id, "which branch?");
    expect(retryTask(db, blocked.id).status).toBe("ready");

    const active = makeTask(db);
    expect(() => retryTask(db, active.id)).toThrow(/is ready and cannot be retried/);
    expect(() => retryTask(db, "nope")).toThrow(/Task not found/);
    db.close();
  });
});

describe("cancelTask", () => {
  test("in_progress -> cancelled with completed_at and a cancelled event", () => {
    const db = freshDb();
    const task = makeTask(db);
    startTask(db, task.id, { acpSessionId: "sess-2" });
    const cancelled = cancelTask(db, task.id, "cli", 3_000);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.completedAt).toBe(3_000);
    expect(cancelled.acpSessionId).toBeNull();
    const last = listTaskEvents(db, task.id).at(-1)!;
    expect(last.kind).toBe("cancelled");
    expect(last.payload).toEqual({ from: "in_progress", source: "cli" });
    db.close();
  });

  test("cancels the task's pending approval but leaves other tasks' approvals alone", () => {
    const db = freshDb();
    const victim = makeTask(db);
    const other = makeTask(db);
    startTask(db, victim.id, { acpSessionId: "s" });
    startTask(db, other.id, { acpSessionId: "o" });
    const victimApproval = createApprovalRecord(db, { taskId: victim.id, preview: "rm -rf build" });
    const otherApproval = createApprovalRecord(db, { taskId: other.id, preview: "npm test" });
    cancelTask(db, victim.id, "telegram", 4_000);
    expect(getApprovalRecord(db, victimApproval.id)?.status).toBe("cancelled");
    expect(getApprovalRecord(db, victimApproval.id)?.resolvedBy).toBe("telegram");
    expect(getApprovalRecord(db, otherApproval.id)?.status).toBe("pending");
    db.close();
  });

  test("todo, ready, waiting_approval and blocked can be cancelled; terminal states cannot", () => {
    const db = freshDb();
    const dep = makeTask(db);
    const todo = createTask(db, { title: "t", projectSlug: "demo", workflow: "single-pass", dependsOn: [dep.id] });
    expect(todo.status).toBe("todo");
    expect(cancelTask(db, todo.id).status).toBe("cancelled");
    const ready = makeTask(db);
    expect(cancelTask(db, ready.id).status).toBe("cancelled");
    expect(() => cancelTask(db, ready.id)).toThrow(/is cancelled and cannot be cancelled/);
    const done = makeTask(db);
    startTask(db, done.id);
    completeTask(db, done.id, "ok");
    expect(() => cancelTask(db, done.id)).toThrow(/is done and cannot be cancelled/);
    db.close();
  });

  test("cancel then retry round-trips back to ready with no stale session", () => {
    const db = freshDb();
    const task = makeTask(db);
    startTask(db, task.id, { acpSessionId: "sess-3" });
    cancelTask(db, task.id);
    expect(getTask(db, task.id)?.status).toBe("cancelled");
    const retried = retryTask(db, task.id, "telegram");
    expect(retried.status).toBe("ready");
    expect(retried.acpSessionId).toBeNull();
    expect(listTaskEvents(db, task.id).map((event) => event.kind)).toEqual(["created", "started", "cancelled", "retried"]);
    db.close();
  });
});
