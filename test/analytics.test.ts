import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { appConfigSchema } from "../src/config";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { startWsServer } from "../src/channels/ws-server";
import {
  completeTask,
  createApprovalRecord,
  createTask,
  createWaveTasks,
  finishTaskAttempt,
  getAnalyticsSnapshot,
  listTaskAttempts,
  recordTaskAttemptStart,
  resolveApprovalRecord,
  saveTaskDiffSnapshot,
  setTaskPrUrl,
  startTask,
} from "../src/kanban/state";

describe("analytics & task_attempts", () => {
  test("computes daily buckets, judge first-pass rate, durations, waves, PR counts, and top approval reasons", () => {
    const db = openDatabase(":memory:");
    const now = 1_767_000_000; // fixed timestamp
    try {
      const [t1, t2] = createWaveTasks(
        db,
        "w-alpha",
        [
          { key: "a", title: "Task A", projectSlug: "demo", workflow: "gated" },
          { key: "b", title: "Task B", projectSlug: "demo", workflow: "gated", dependsOn: ["a"] },
        ],
        now - 3600,
      );
      startTask(db, t1!.id, undefined, now - 3000);
      const j1 = recordTaskAttemptStart(db, { taskId: t1!.id, kind: "judge", attempt: 1, model: "j", startedAt: now - 2800 });
      finishTaskAttempt(db, j1, { finishedAt: now - 2790, durationMs: 10_000, verdict: "PASS", summary: "ok" });
      setTaskPrUrl(db, t1!.id, "https://github.com/org/repo/pull/1", now - 2700);
      completeTask(db, t1!.id, "done 1", now - 2700); // duration = 300s

      startTask(db, t2!.id, undefined, now - 2000);
      const j2a = recordTaskAttemptStart(db, { taskId: t2!.id, kind: "judge", attempt: 1, model: "j", startedAt: now - 1900 });
      finishTaskAttempt(db, j2a, { finishedAt: now - 1890, durationMs: 10_000, verdict: "CHANGES_REQUESTED", summary: "fix test" });
      const j2b = recordTaskAttemptStart(db, { taskId: t2!.id, kind: "judge", attempt: 2, model: "j", startedAt: now - 1500 });
      finishTaskAttempt(db, j2b, { finishedAt: now - 1490, durationMs: 10_000, verdict: "PASS", summary: "ok" });
      completeTask(db, t2!.id, "done 2", now - 1400); // duration = 600s

      const ap1 = createApprovalRecord(db, { taskId: t1!.id, preview: "git push origin feat/a" }, now - 2500);
      resolveApprovalRecord(db, ap1.id, "approved", "cli", now - 2490);
      const ap2 = createApprovalRecord(db, { taskId: t2!.id, preview: "git push origin feat/a" }, now - 1300);
      resolveApprovalRecord(db, ap2.id, "denied", "cli", now - 1290);

      const snap = getAnalyticsSnapshot(db, { days: 7, now });
      expect(snap.days).toBe(7);
      expect(snap.daily.length).toBe(7);
      expect(snap.totals.done).toBe(2);
      expect(snap.totals.prCount).toBe(1);
      expect(snap.waves).toEqual({ total: 1, completed: 1, active: 0 });
      expect(snap.judge).toEqual({
        totalTasksJudged: 2,
        firstPassCount: 1,
        firstPassRatePct: 50,
        totalJudgeRounds: 3,
        avgRounds: 1.5,
      });
      expect(snap.durations).toEqual({ avgTaskSec: 450, medianTaskSec: 450, sampleCount: 2 });
      expect(snap.approvals.total).toBe(2);
      expect(snap.approvals.approved).toBe(1);
      expect(snap.approvals.denied).toBe(1);
      expect(snap.approvals.topReasons[0]).toEqual({ label: "git push origin feat/a", count: 2 });

      expect(listTaskAttempts(db, t2!.id).length).toBe(2);
    } finally {
      db.close();
    }
  });

  test("ws-server serves /api/analytics, /api/tasks/:id/attempts, /api/tasks/:id/pr, and snapshot diff fallback", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "test", projects: [{ slug: "demo", paths: ["/tmp"] }] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp",
    });
    const ws = await startWsServer({
      port: 0,
      token: "tok",
      orchestrator: orch,
      db,
      meta: { profile: "test", version: "0.9.0", executionMode: "gated", models: { hub: "", worker: "", judge: "" }, telegramEnabled: false, projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }] },
    });
    try {
      const t = createTask(db, { projectSlug: "demo", title: "Demo task", workflow: "gated" });
      const a1 = recordTaskAttemptStart(db, { taskId: t.id, kind: "worker", attempt: 1, model: "m1" });
      finishTaskAttempt(db, a1, { durationMs: 1200, verdict: "ok", summary: "done" });
      saveTaskDiffSnapshot(db, t.id, { diff: "+hello\n", commits: ["abc feat"] });

      const headers = { authorization: "Bearer tok", "content-type": "application/json" };
      const analyticsRes = await fetch(`http://127.0.0.1:${ws.port}/api/analytics?days=7`, { headers });
      expect(analyticsRes.status).toBe(200);
      const analyticsBody = (await analyticsRes.json()) as { days: number; totals: { total: number } };
      expect(analyticsBody.days).toBe(7);
      expect(analyticsBody.totals.total).toBe(1);

      const attRes = await fetch(`http://127.0.0.1:${ws.port}/api/tasks/${t.id}/attempts`, { headers });
      expect(attRes.status).toBe(200);
      const attBody = (await attRes.json()) as { attempts: Array<{ kind: string }> };
      expect(attBody.attempts.length).toBe(1);

      const diffRes = await fetch(`http://127.0.0.1:${ws.port}/api/tasks/${t.id}/diff`, { headers });
      const diffBody = (await diffRes.json()) as { available: boolean; snapshot?: boolean; diff: string };
      expect(diffBody.available).toBe(true);
      expect(diffBody.snapshot).toBe(true);
      expect(diffBody.diff).toContain("+hello");

      // Rejects non-http(s) PR URL
      const badPr = await fetch(`http://127.0.0.1:${ws.port}/api/tasks/${t.id}/pr`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prUrl: "javascript:alert(1)" }),
      });
      expect(badPr.status).toBe(400);

      const goodPr = await fetch(`http://127.0.0.1:${ws.port}/api/tasks/${t.id}/pr`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prUrl: "https://github.com/org/repo/pull/5" }),
      });
      expect(goodPr.status).toBe(200);
      const goodBody = (await goodPr.json()) as { task: { prUrl: string } };
      expect(goodBody.task.prUrl).toBe("https://github.com/org/repo/pull/5");
    } finally {
      await ws.close();
      db.close();
    }
  });
});
