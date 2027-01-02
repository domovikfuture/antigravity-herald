// `herald retro`: offline, deterministic unit tests covering empty/missing DB,
// populated DB with task durations, approval channels & wait latencies,
// supervisor escalations, log parsing (restarts, quota/geo-block/auth, webhook
// bursts), secret redaction, and CLI formatting (--json + text).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import {
  appendMessage,
  blockTask,
  cancelTask,
  completeTask,
  createApprovalRecord,
  createTask,
  failTask,
  insertTaskEvent,
  resolveApprovalRecord,
  startTask,
} from "../src/kanban/state";
import { analyzeRetro, formatRetroChatSummary, formatRetroDuration, formatRetroReport } from "../src/retro";

const tempDirs: string[] = [];
const FIXED_NOW = 1_800_000_000; // 2027-01-15T08:00:00Z
const FAKE_SECRET = "herald_retro_secret_value_991122";
const FAKE_TOKEN = "123456789:FAKE_RETRO_TELEGRAM_TOKEN";

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-retro-"));
  tempDirs.push(dir);
  return dir;
}

describe("formatRetroDuration", () => {
  test("formats seconds, minutes, hours, and null cleanly", () => {
    expect(formatRetroDuration(null)).toBe("n/a");
    expect(formatRetroDuration(0)).toBe("0s");
    expect(formatRetroDuration(45)).toBe("45s");
    expect(formatRetroDuration(120)).toBe("2m");
    expect(formatRetroDuration(135)).toBe("2m 15s");
    expect(formatRetroDuration(3600)).toBe("1h");
    expect(formatRetroDuration(3900)).toBe("1h 5m");
  });
});

describe("analyzeRetro", () => {
  test("absent hub.db returns zeroed retrospective and never creates hub.db", () => {
    const home = makeHome();
    const report = analyzeRetro({ homeDir: home, days: 7, now: () => FIXED_NOW });

    expect(existsSync(join(home, "hub.db"))).toBe(false);
    expect(report.days).toBe(7);
    expect(report.since).toBe(FIXED_NOW - 7 * 86_400);
    expect(report.sources).toEqual({ dbPresent: false, logFiles: [] });
    expect(report.tasks).toEqual({
      total: 0,
      done: 0,
      failed: 0,
      blocked: 0,
      cancelled: 0,
      inProgress: 0,
      ready: 0,
      avgDurationSec: null,
      medianDurationSec: null,
      longestDurationSec: null,
      longestTask: null,
      durationSampleCount: 0,
    });
    expect(report.approvals.total).toBe(0);
    expect(report.approvals.waitTime).toEqual({
      sampleCount: 0,
      totalSec: 0,
      medianSec: null,
      avgSec: null,
      maxSec: null,
    });
    expect(report.health.quotaErrors).toBe(0);
    expect(report.health.geoBlockErrors).toBe(0);
    expect(report.health.authErrors).toBe(0);
    expect(report.health.daemonRestarts).toBe(0);
    expect(report.health.webhookBursts).toBe(0);
    expect(report.suggestions).toEqual([]);

    const text = formatRetroReport(report);
    expect(text).toContain("Herald retro (last 7d) [no hub.db]");
    expect(text).toContain("outcomes: total=0  done=0  failed=0  blocked=0  cancelled=0");
    expect(text).toContain("No recurring operational friction detected in this window.");
  });

  test("empty hub.db returns zeroed retrospective cleanly", () => {
    const home = makeHome();
    const db = openDatabase(join(home, "hub.db"));
    db.close();

    const report = analyzeRetro({ homeDir: home, days: 7, now: () => FIXED_NOW });
    expect(report.sources.dbPresent).toBe(true);
    expect(report.tasks.total).toBe(0);
    expect(report.approvals.total).toBe(0);
    expect(report.suggestions).toEqual([]);
  });

  test("populated hub.db + daemon logs computes tasks, approvals, latencies, health, suggestions, and redacts secrets", () => {
    const home = makeHome();
    writeFileSync(
      join(home, ".env"),
      `TELEGRAM_BOT_TOKEN=${FAKE_TOKEN}\nAPI_KEY=${FAKE_SECRET}\n`,
      { mode: 0o600 },
    );

    const db = openDatabase(join(home, "hub.db"));
    try {
      // Stale task outside the 7-day window (10 days ago) — must be excluded
      const oldTask = createTask(
        db,
        { title: "Old task", projectSlug: "legacy", workflow: "single-pass" },
        FIXED_NOW - 10 * 86_400,
      );
      startTask(db, oldTask.id, { workspacePath: home, branchName: "old" }, FIXED_NOW - 10 * 86_400 + 10);
      completeTask(db, oldTask.id, "done", FIXED_NOW - 10 * 86_400 + 5000);

      // In-window tasks:
      // 1. Done in 120s
      const t1 = createTask(
        db,
        { title: "Ship API endpoint", projectSlug: "backend", workflow: "gated" },
        FIXED_NOW - 3600,
      );
      startTask(db, t1.id, { workspacePath: home, branchName: "feat/api" }, FIXED_NOW - 3500);
      completeTask(db, t1.id, "shipped", FIXED_NOW - 3380); // 120s

      // 2. Done in 600s (longest task, title contains secret to verify redaction)
      const t2 = createTask(
        db,
        { title: `Refactor auth with ${FAKE_SECRET}`, projectSlug: "backend", workflow: "single-pass" },
        FIXED_NOW - 2400,
      );
      startTask(db, t2.id, { workspacePath: home, branchName: "feat/auth" }, FIXED_NOW - 2000);
      completeTask(db, t2.id, "done", FIXED_NOW - 1400); // 600s

      // 3. Failed in 180s with geo-block + auth error
      const t3 = createTask(
        db,
        { title: "Deploy staging", projectSlug: "infra", workflow: "single-pass" },
        FIXED_NOW - 1500,
      );
      startTask(db, t3.id, { workspacePath: home, branchName: "feat/deploy" }, FIXED_NOW - 1200);
      failTask(db, t3.id, "FAILED_PRECONDITION: User location is not supported for the API use", FIXED_NOW - 1020); // 180s

      // 4. Blocked task
      const t4 = createTask(
        db,
        { title: "Schema decision", projectSlug: "backend", workflow: "single-pass" },
        FIXED_NOW - 900,
      );
      startTask(db, t4.id, { workspacePath: home, branchName: "feat/schema" }, FIXED_NOW - 850);
      blockTask(db, t4.id, "Which column type?", null, FIXED_NOW - 800);

      // 5. Cancelled task
      const t5 = createTask(
        db,
        { title: "Drop me", projectSlug: "infra", workflow: "single-pass" },
        FIXED_NOW - 700,
      );
      cancelTask(db, t5.id, "cli", FIXED_NOW - 650);

      // Events: quota_retry, recovered, supervisor_escalate (with secret!)
      insertTaskEvent(db, t1.id, "quota_retry", { backoffSec: 120 }, FIXED_NOW - 3450);
      insertTaskEvent(db, t3.id, "recovered", { from: "in_progress", reason: "recovered after daemon restart" }, FIXED_NOW - 1100);
      insertTaskEvent(
        db,
        t1.id,
        "supervisor_escalate",
        { title: "run_command", reason: `Command touches production db with ${FAKE_SECRET}` },
        FIXED_NOW - 3420,
      );
      insertTaskEvent(
        db,
        t2.id,
        "supervisor_escalate",
        { title: "run_command", reason: `Command touches production db with ${FAKE_SECRET}` },
        FIXED_NOW - 1900,
      );
      // System message with auth error
      appendMessage(
        db,
        {
          role: "system",
          source: "system",
          content: "Telegram rejected the bot token (HTTP 401)",
        },
        FIXED_NOW - 500,
      );

      // Approvals inside window:
      // a1: telegram, wait 30s
      createApprovalRecord(
        db,
        { id: "ap_1", taskId: t1.id, preview: `bun test --token ${FAKE_SECRET}` },
        FIXED_NOW - 3400,
      );
      resolveApprovalRecord(db, "ap_1", "approved", "telegram", FIXED_NOW - 3370);

      // a2: telegram, wait 90s (same repeated pattern!)
      createApprovalRecord(
        db,
        { id: "ap_2", taskId: t2.id, preview: `bun test --token ${FAKE_SECRET}` },
        FIXED_NOW - 1800,
      );
      resolveApprovalRecord(db, "ap_2", "approved", "telegram", FIXED_NOW - 1710);

      // a3: cli, wait 60s
      createApprovalRecord(
        db,
        { id: "ap_3", taskId: t1.id, preview: "git push origin feat/api" },
        FIXED_NOW - 3300,
      );
      resolveApprovalRecord(db, "ap_3", "denied", "cli", FIXED_NOW - 3240);

      // a4: timeout, wait 300s
      createApprovalRecord(
        db,
        { id: "ap_4", taskId: t3.id, preview: "docker compose up -d" },
        FIXED_NOW - 1150,
      );
      resolveApprovalRecord(db, "ap_4", "timeout", "timeout", FIXED_NOW - 850);

      // a5: cancelled (excluded from human wait time)
      createApprovalRecord(
        db,
        { id: "ap_5", taskId: t5.id, preview: "rm -rf tmp" },
        FIXED_NOW - 680,
      );
      db.run(
        "UPDATE approvals SET status = 'cancelled', resolved_by = 'system', resolved_at = ? WHERE id = ?",
        [FIXED_NOW - 650, "ap_5"],
      );

      // Stale approval outside window — must be excluded
      createApprovalRecord(
        db,
        { id: "ap_old", taskId: oldTask.id, preview: "npm publish" },
        FIXED_NOW - 10 * 86_400,
      );
      resolveApprovalRecord(db, "ap_old", "approved", "cli", FIXED_NOW - 10 * 86_400 + 20);
    } finally {
      db.close();
    }

    // Logs: daemon.log + daemon.err.log with stale and in-window lines
    mkdirSync(join(home, "logs"), { recursive: true });
    const ts = (offsetSec: number): string => new Date((FIXED_NOW + offsetSec) * 1000).toISOString();
    writeFileSync(
      join(home, "logs", "daemon.log"),
      [
        // Stale lines (12 days ago) — must be ignored
        `${ts(-12 * 86_400)} herald daemon ready: profile=old ws=http://127.0.0.1:47310 telegram=off cron=0 jobs recovered=0`,
        `${ts(-12 * 86_400)} slack webhook delivery failed (HTTP 500)`,
        // In-window restarts (3 restarts)
        `${ts(-5000)} herald daemon ready: profile=default ws=http://127.0.0.1:47310 telegram=on cron=1 jobs recovered=0`,
        `${ts(-2500)} herald daemon ready: profile=default ws=http://127.0.0.1:47310 telegram=on cron=1 jobs recovered=1`,
        `${ts(-100)} herald daemon ready: profile=default ws=http://127.0.0.1:47310 telegram=on cron=1 jobs recovered=0`,
        // Webhook burst #1 (3 errors within 60s)
        `${ts(-4000)} slack webhook delivery failed (HTTP 502)`,
        `${ts(-3980)} slack webhook delivery failed (HTTP 502)`,
        `${ts(-3950)} slack webhook delivery error: ETIMEDOUT`,
        // Webhook burst #2 (still failing summary 1h later)
        `${ts(-400)} discord webhook still failing (5 consecutive failure(s), 4 event(s) suppressed; last: HTTP 503)`,
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(home, "logs", "daemon.err.log"),
      [
        `${ts(-3000)} RESOURCE_EXHAUSTED (code 429) while calling model`,
        `${ts(-2900)} This feature is not available in your region`,
      ].join("\n") + "\n",
    );

    const report = analyzeRetro({ homeDir: home, days: 7, now: () => FIXED_NOW });

    expect(report.sources).toEqual({ dbPresent: true, logFiles: ["daemon.log", "daemon.err.log"] });

    // Task outcomes & durations: [120, 180, 600] -> avg 300, median 180, longest 600
    expect(report.tasks.total).toBe(5);
    expect(report.tasks.done).toBe(2);
    expect(report.tasks.failed).toBe(1);
    expect(report.tasks.blocked).toBe(1);
    expect(report.tasks.cancelled).toBe(1);
    expect(report.tasks.avgDurationSec).toBe(300);
    expect(report.tasks.medianDurationSec).toBe(180);
    expect(report.tasks.longestDurationSec).toBe(600);
    expect(report.tasks.longestTask?.projectSlug).toBe("backend");
    expect(report.tasks.longestTask?.title).toContain("[REDACTED]");
    expect(report.tasks.longestTask?.title).not.toContain(FAKE_SECRET);

    // Approvals: 5 in window (a1..a5)
    expect(report.approvals.total).toBe(5);
    expect(report.approvals.approved).toBe(2);
    expect(report.approvals.denied).toBe(1);
    expect(report.approvals.timeout).toBe(1);
    expect(report.approvals.cancelled).toBe(1);
    expect(report.approvals.byChannel).toEqual({
      telegram: 2,
      cli: 1,
      timeout: 1,
      cancelled: 1,
      web: 0,
      other: 0,
    });
    // Wait samples (non-cancelled): [30, 60, 90, 300] -> total 480, median 75, avg 120, max 300
    expect(report.approvals.waitTime).toEqual({
      sampleCount: 4,
      totalSec: 480,
      medianSec: 75,
      avgSec: 120,
      maxSec: 300,
    });
    expect(report.approvals.topPatterns[0]).toEqual({
      pattern: "bun test --token [REDACTED]",
      count: 2,
      projects: ["backend"],
    });
    expect(report.approvals.topSupervisorReasons[0]).toEqual({
      reason: "Command touches production db with [REDACTED]",
      count: 2,
      projects: ["backend"],
    });

    // Health
    expect(report.health.quotaErrors).toBe(2); // 1 DB quota_retry + 1 log line
    expect(report.health.geoBlockErrors).toBe(2); // 1 DB failed task + 1 log line
    expect(report.health.authErrors).toBe(1); // 1 DB system message
    expect(report.health.daemonRestarts).toBe(3); // 3 in-window daemon ready lines
    expect(report.health.recoveredTasks).toBe(1);
    expect(report.health.webhookErrors).toBe(4);
    expect(report.health.webhookBursts).toBe(2);

    // Suggestions should include concrete allow-cmd, supervisor, timeout, geo-block, quota, auth, restarts, webhooks
    const suggestionText = report.suggestions.map((s) => s.message).join("\n");
    expect(suggestionText).toContain('herald permissions allow-cmd "^bun test\\b" --project backend');
    expect(suggestionText).toContain("AI Supervisor repeatedly escalated (2x)");
    expect(suggestionText).toContain("herald permissions list --project backend");
    expect(suggestionText).not.toContain("permissions audit");
    expect(suggestionText).toContain("timed out waiting for a human");
    expect(suggestionText).toContain("runtime.approvalTimeoutSec");
    expect(suggestionText).not.toContain("guardrails.approvalTimeoutSec");
    expect(suggestionText).toContain("herald doctor --network");
    expect(suggestionText).toContain("herald usage");
    expect(suggestionText).toContain("agy login");
    expect(suggestionText).toContain("herald logs --lines 200");
    expect(suggestionText).toContain("herald webhooks test");

    // Zero secret leakage in JSON, text, and concise chat summary
    const serialized = JSON.stringify(report);
    const formatted = formatRetroReport(report);
    const chatSummary = formatRetroChatSummary(report);
    expect(serialized).not.toContain(FAKE_SECRET);
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(formatted).not.toContain(FAKE_SECRET);
    expect(formatted).not.toContain(FAKE_TOKEN);
    expect(chatSummary).not.toContain(FAKE_SECRET);
    expect(chatSummary).not.toContain(FAKE_TOKEN);
    expect(formatted).toContain("Herald retro (last 7d) [hub.db + daemon.log, daemon.err.log]");
    expect(formatted).toContain("telegram=2  cli=1  timeout=1  cancelled=1");
    expect(formatted).toContain("human wait: total=8m  median=1m 15s  max=5m (4 resolved)");
    expect(formatted).toContain("webhook_errors=4  webhook_bursts=2");
    expect(chatSummary).toContain("Herald retro (last 7d)");
    expect(chatSummary).toContain("Tasks: total=5 (done=2, failed=1, blocked=1, cancelled=1)");
    expect(chatSummary).toContain("Approvals: total=5 (tg=2, cli=1, timeout=1, cancelled=1)");
    expect(chatSummary).toContain("runtime.approvalTimeoutSec");
    expect(chatSummary).not.toContain("guardrails.approvalTimeoutSec");
    expect(chatSummary).not.toContain("permissions audit");
  });

  test("never suggests allow-cmd for shell wrappers or unsafe prefixes (export, set, cd, env, sh, bash, zsh, sudo)", () => {
    const unsafeCommands = [
      "export NODE_ENV=test && bun test",
      "Run command: set -euo pipefail && make",
      "cd /tmp && rm -rf build",
      "env FOO=bar bun test",
      "sh -c 'echo hi'",
      "bash -lc 'git status'",
      "zsh -c 'ls'",
      "sudo launchctl kickstart -k gui/501/com.herald.default",
    ];

    for (const cmd of unsafeCommands) {
      const home = makeHome();
      const db = openDatabase(join(home, "hub.db"));
      try {
        const task = createTask(
          db,
          { title: "Test unsafe prefix", projectSlug: "ops", workflow: "single-pass" },
          FIXED_NOW - 1000,
        );
        createApprovalRecord(db, { id: "ap_u1", taskId: task.id, preview: cmd }, FIXED_NOW - 900);
        resolveApprovalRecord(db, "ap_u1", "approved", "telegram", FIXED_NOW - 850);
        createApprovalRecord(db, { id: "ap_u2", taskId: task.id, preview: cmd }, FIXED_NOW - 800);
        resolveApprovalRecord(db, "ap_u2", "approved", "telegram", FIXED_NOW - 750);
      } finally {
        db.close();
      }

      const report = analyzeRetro({ homeDir: home, days: 7, now: () => FIXED_NOW });
      const approvalSuggestions = report.suggestions
        .filter((s) => s.category === "approvals")
        .map((s) => s.message);
      expect(approvalSuggestions.length).toBe(1);
      expect(approvalSuggestions[0]).not.toContain("permissions allow-cmd");
      expect(approvalSuggestions[0]).not.toContain("^export");
      expect(approvalSuggestions[0]).toContain("herald permissions list --project ops");
    }
  });
});
