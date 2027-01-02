// Comprehensive tests for v0.5.0 Control Plane APIs (`src/channels/ws-api.ts`,
// `src/daemon-api.ts`), `computeTaskMetrics`, `listPermissionAudit`, and
// `herald permissions audit` CLI.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliIO } from "../src/cli";
import { appConfigSchema, loadConfig, type AppConfig } from "../src/config";
import { openDatabase } from "../src/db";
import { HubOrchestrator } from "../src/hub/orchestrator";
import {
  computeTaskMetrics,
  createApprovalRecord,
  createTask,
  insertTaskEvent,
  listPermissionAudit,
  listTaskEvents,
  MAX_WORKER_TASK_BODY_CHARS,
  resolveApprovalRecord,
} from "../src/kanban/state";
import { startWsServer } from "../src/channels/ws-server";
import { buildDaemonWsApi } from "../src/daemon-api";
import { upgradePendingPath, type DeferredRestartOptions, type RunUpgradeOptions } from "../src/upgrade";

const TOKEN = "ws-api-test-token-0123456789";

function makePngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
}

function makeTempHome(): { home: string; projectDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "herald-ws-api-"));
  const home = join(root, "home");
  const projectDir = join(root, "proj");
  mkdirSync(join(home, "logs"), { recursive: true });
  mkdirSync(join(home, "inbox"), { recursive: true });
  mkdirSync(join(home, "skills", "test-skill"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(
      {
        profile: "studio-test",
        wsPort: 47399,
        execution: { mode: "gated" },
        guardrails: { mode: "workspace" },
        projects: [{ slug: "alpha", name: "Alpha", paths: [projectDir], defaultBranch: "main" }],
        mcpServers: [
          {
            name: "docs",
            type: "stdio",
            command: "/usr/bin/env",
            args: ["echo"],
            enabled: true,
            roles: ["hub", "worker"],
          },
        ],
        cronJobs: [
          {
            id: "nightly-check",
            intervalSec: 3600,
            command: "echo ok",
            deliver: "always",
          },
        ],
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  writeFileSync(join(home, ".env"), "MY_SECRET=super-secret-value-xyz\n", { mode: 0o600 });
  writeFileSync(join(home, "daemon.token"), `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(home, "soul.md"), "Be concise and clear.\n", { mode: 0o600 });
  writeFileSync(join(home, "user.md"), "- Prefers TypeScript.\n", { mode: 0o600 });
  writeFileSync(join(home, "memory.md"), "- Repo uses bun test.\n", { mode: 0o600 });
  writeFileSync(
    join(home, "skills", "test-skill", "SKILL.md"),
    "---\nname: test-skill\ndescription: Use when testing skills studio API.\n---\nAlways check tests.\n",
    { mode: 0o600 },
  );
  writeFileSync(
    join(home, "logs", "daemon.log"),
    "line 1 ok\nline 2 leaked=super-secret-value-xyz\nline 3 ready\n",
  );
  return {
    home,
    projectDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeCliIO(): CliIO & { out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  return {
    stdin: process.stdin,
    stdout: { write: (s: string) => { stdout += s; return true; } } as unknown as CliIO["stdout"],
    stderr: { write: (s: string) => { stderr += s; return true; } } as unknown as CliIO["stderr"],
    env: {},
    cwd: process.cwd(),
    out: () => stdout,
    err: () => stderr,
  };
}

describe("v0.5.0 Control Plane APIs & Audit CLI", () => {
  test("config, permissions rules, MCP toggle, audit log, metrics, memory, skills, cron, search, logs, uploads, and media security", async () => {
    const { home, projectDir, cleanup } = makeTempHome();
    const db = openDatabase(join(home, "hub.db"));
    let liveConfig: AppConfig = loadConfig(home).config;
    const secrets = { MY_SECRET: "super-secret-value-xyz" };
    const secretVals = ["super-secret-value-xyz", TOKEN];

    const orch = new HubOrchestrator({
      db,
      config: liveConfig,
      secrets: secretVals,
      runnerFactory: () => {
        throw new Error("no ACP in ws-api test");
      },
    });

    // Seed task + supervisor audit + approval + metrics
    const task = createTask(db, { title: "Verify studio metrics", projectSlug: "alpha", workflow: "gated" }, 1000);
    insertTaskEvent(db, task.id, "judge_verdict", { verdict: "CHANGES_REQUESTED" }, 1010);
    insertTaskEvent(
      db,
      task.id,
      "supervisor_allow",
      { title: "read_file", reason: "safe read super-secret-value-xyz" },
      1015,
    );
    insertTaskEvent(db, task.id, "waiting_approval", {}, 1020);
    createApprovalRecord(db, { id: "ap_audit_1", taskId: task.id, preview: "git push origin feat" }, 1020);
    resolveApprovalRecord(db, "ap_audit_1", "approved", "cli", 1025);

    const events = listTaskEvents(db, task.id);
    const metrics = computeTaskMetrics(task, events, 1050);
    expect(metrics.judgeRounds).toBe(1);
    expect(metrics.supervisorAllow).toBe(1);
    expect(metrics.approvals).toBe(1);

    const auditDirect = listPermissionAudit(db, { taskId: task.id });
    expect(auditDirect.length).toBe(2);

    const api = buildDaemonWsApi({
      homeDir: home,
      db,
      orchestrator: orch,
      getConfig: () => liveConfig,
      getSecrets: () => secrets,
      getSecretValues: () => secretVals,
      getScheduler: () => null,
      reloadConfig: () => {
        liveConfig = loadConfig(home).config;
        return {
          ok: true,
          reloaded: ["config"],
          mcpCount: liveConfig.mcpServers.filter((s) => s.enabled).length,
          projectCount: liveConfig.projects.length,
          cron: { ok: true, count: 1, added: [], removed: [], updated: [] },
        };
      },
      reloadCron: () => {
        liveConfig = loadConfig(home).config;
        return { ok: true, count: 1, added: [], removed: [], updated: [] };
      },
    });

    const server = await startWsServer({
      port: 0,
      token: TOKEN,
      orchestrator: orch,
      db,
      api,
      meta: {
        profile: liveConfig.profile,
        version: "0.5.0",
        executionMode: liveConfig.execution.mode,
        guardrailsMode: liveConfig.guardrails.mode,
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "main" }],
      },
    });

    const auth = { authorization: `Bearer ${TOKEN}` };
    const jsonAuth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    try {
      // 1. Auth gate on new routes
      expect((await fetch(`${server.url}/api/config`)).status).toBe(401);
      expect((await fetch(`${server.url}/api/memory`)).status).toBe(401);
      expect((await fetch(`${server.url}/api/skills`)).status).toBe(401);
      expect((await fetch(`${server.url}/api/permissions/audit`)).status).toBe(401);
      expect((await fetch(`${server.url}/api/logs`)).status).toBe(401);

      // 2. GET /api/config + PATCH /api/config (mode + models)
      const cfgRes = await fetch(`${server.url}/api/config`, { headers: auth });
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as { guardrails: { mode: string }; mcpServers: Array<{ name: string; enabled: boolean }> };
      expect(cfg.guardrails.mode).toBe("workspace");
      expect(cfg.mcpServers[0]?.enabled).toBe(true);

      const patchRes = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({
          guardrailsMode: "auto",
          executionMode: "single-pass",
          maxInProgress: 3,
          models: { worker: "my-model" },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        ok: boolean;
        config: {
          guardrails: { mode: string };
          executionMode: string;
          runtime?: { maxInProgress: number };
          models: { worker: string };
        };
      };
      expect(patched.ok).toBe(true);
      expect(patched.config.guardrails.mode).toBe("auto");
      expect(patched.config.executionMode).toBe("single-pass");
      expect(patched.config.runtime?.maxInProgress).toBe(3);
      expect(patched.config.models.worker).toBe("my-model");

      const badParallel = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ maxInProgress: 0 }),
      });
      expect(badParallel.status).toBe(400);
      const tooManyParallel = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ maxInProgress: 99 }),
      });
      expect(tooManyParallel.status).toBe(400);

      // 2b. v0.6.0 quotaFloorPct & workerFallback validation + general task + complexity + manual complete
      const badFloorLow = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ quotaFloorPct: -1 }),
      });
      expect(badFloorLow.status).toBe(400);

      // 2c. v0.13.0 webhookEvents PATCH validation & persistence
      const whPatchRes = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ webhookEvents: ["done", "failed", "done"] }),
      });
      expect(whPatchRes.status).toBe(200);
      const whPatched = (await whPatchRes.json()) as {
        ok: boolean;
        config: { notifications?: { webhookEvents?: string[] } };
      };
      expect(whPatched.ok).toBe(true);
      expect(whPatched.config.notifications?.webhookEvents).toEqual(["done", "failed"]);

      const badWhPatch = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ webhookEvents: ["done", "not_a_real_event"] }),
      });
      expect(badWhPatch.status).toBe(400);

      // 2d. v0.14.0 preventSleep PATCH validation & persistence
      const sleepPatchRes = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ preventSleep: "while-busy" }),
      });
      expect(sleepPatchRes.status).toBe(200);
      const sleepPatched = (await sleepPatchRes.json()) as {
        ok: boolean;
        config: { runtime?: { preventSleep?: string } };
      };
      expect(sleepPatched.ok).toBe(true);
      expect(sleepPatched.config.runtime?.preventSleep).toBe("while-busy");

      const badSleepPatch = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ preventSleep: "forever" }),
      });
      expect(badSleepPatch.status).toBe(400);
      const badFloorHigh = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ quotaFloorPct: 96 }),
      });
      expect(badFloorHigh.status).toBe(400);
      const okBudget = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ quotaFloorPct: 20, workerFallback: ["fallback-a", "fallback-b"] }),
      });
      expect(okBudget.status).toBe(200);
      const budgetBody = (await okBudget.json()) as {
        ok: boolean;
        config: { runtime: { quotaFloorPct: number }; models: { workerFallback: string[] } };
      };
      expect(budgetBody.config.runtime.quotaFloorPct).toBe(20);
      expect(budgetBody.config.models.workerFallback).toEqual(["fallback-a", "fallback-b"]);

      const generalCreate = await fetch(`${server.url}/api/tasks`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          projectSlug: "general",
          title: "WordPress banner update",
          workflow: "gated",
          complexity: "complex",
        }),
      });
      expect(generalCreate.status).toBe(201);
      const generalTask = ((await generalCreate.json()) as {
        task: {
          id: string;
          projectSlug: string;
          workflow: string;
          complexity: string;
        };
      }).task;
      expect(generalTask.projectSlug).toBe("general");
      expect(generalTask.workflow).toBe("single-pass");
      expect(generalTask.complexity).toBe("complex");

      const depCreate = await fetch(`${server.url}/api/tasks`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          projectSlug: "general",
          title: "Verify banner live",
          dependsOn: [generalTask.id],
        }),
      });
      expect(depCreate.status).toBe(201);
      const depTask = ((await depCreate.json()) as { task: { id: string; status: string } }).task;
      expect(depTask.status).toBe("todo");

      const completeRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/complete`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ summary: "Done manually in WordPress" }),
      });
      expect(completeRes.status).toBe(200);
      const completed = ((await completeRes.json()) as { ok: true; task: { status: string; resultSummary: string } }).task;
      expect(completed.status).toBe("done");
      expect(completed.resultSummary).toBe("Done manually in WordPress");

      const depAfter = await fetch(`${server.url}/api/tasks/${encodeURIComponent(depTask.id)}`, { headers: auth });
      expect(((await depAfter.json()) as { task: { status: string } }).task.status).toBe("ready");

      // 2c. v0.6.1: desktopNotifications, retry with feedback, POST /api/projects, PATCH /api/projects/:slug/setup
      const notifPatch = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ desktopNotifications: false }),
      });
      expect(notifPatch.status).toBe(200);
      expect(((await notifPatch.json()) as { config: { notifications: { desktop: boolean } } }).config.notifications.desktop).toBe(false);

      const badNotif = await fetch(`${server.url}/api/config`, {
        method: "PATCH",
        headers: jsonAuth,
        body: JSON.stringify({ desktopNotifications: "yes" }),
      });
      expect(badNotif.status).toBe(400);

      const retryRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/retry`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ feedback: "Also check mobile footer" }),
      });
      expect(retryRes.status).toBe(200);
      const retried = ((await retryRes.json()) as { task: { status: string; body: string } }).task;
      expect(retried.status).toBe("ready");
      expect(retried.body).toContain("Retry feedback:\nAlso check mobile footer");

      const longDdl = Array.from({ length: 80 }, (_, i) => {
        const n = String(i).padStart(2, "0");
        return `CREATE TABLE ws_tbl_${n} (id BIGSERIAL PRIMARY KEY, col_${n} TEXT NOT NULL DEFAULT 'ws_ok_${n}');`;
      }).join("\n");
      expect(longDdl.length).toBeGreaterThan(6_000);
      const completeRes2 = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/complete`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ summary: "done" }),
      });
      expect(completeRes2.status).toBe(200);
      const longRetryRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/retry`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ feedback: longDdl }),
      });
      expect(longRetryRes.status).toBe(200);
      const longRetriedJson = (await longRetryRes.json()) as { task: { body: string }; warning?: string };
      expect(longRetriedJson.task.body).toContain(`Retry feedback:\n${longDdl}`);
      expect(longRetriedJson.warning).toBeUndefined();
      const wsRetriedEv = listTaskEvents(db, generalTask.id).filter((e) => e.kind === "retried").at(-1);
      expect(wsRetriedEv?.payload.feedback).toBe(longDdl);

      const completeRes3 = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/complete`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ summary: "done again" }),
      });
      expect(completeRes3.status).toBe(200);
      const hugeFeedback = "Z".repeat(MAX_WORKER_TASK_BODY_CHARS + 50);
      const hugeRetryRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(generalTask.id)}/retry`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ feedback: hugeFeedback }),
      });
      expect(hugeRetryRes.status).toBe(200);
      const hugeRetriedJson = (await hugeRetryRes.json()) as { task: { body: string }; warning?: string };
      expect(hugeRetriedJson.task.body).toContain(hugeFeedback);
      expect(hugeRetriedJson.warning).toContain(String(MAX_WORKER_TASK_BODY_CHARS));

      const badProj = await fetch(`${server.url}/api/projects`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ slug: "general", path: projectDir }),
      });
      expect(badProj.status).toBe(400);

      const newProjDir = mkdtempSync(join(tmpdir(), "herald-proj-add-"));
      try {
        const addProj = await fetch(`${server.url}/api/projects`, {
          method: "POST",
          headers: jsonAuth,
          body: JSON.stringify({ slug: "web-app", path: newProjDir, defaultBranch: "master" }),
        });
        expect(addProj.status).toBe(201);
        const addedCfg = ((await addProj.json()) as { config: { projects: Array<{ slug: string; defaultBranch: string }> } }).config;
        expect(addedCfg.projects.some((p) => p.slug === "web-app" && p.defaultBranch === "master")).toBe(true);

        const badSetup = await fetch(`${server.url}/api/projects/web-app/setup`, {
          method: "PATCH",
          headers: jsonAuth,
          body: JSON.stringify({ symlinkFiles: ["../secret.env"], setupCommand: "" }),
        });
        expect(badSetup.status).toBe(400);

        const okSetup = await fetch(`${server.url}/api/projects/web-app/setup`, {
          method: "PATCH",
          headers: jsonAuth,
          body: JSON.stringify({ symlinkFiles: [".env.local"], setupCommand: "npm ci" }),
        });
        expect(okSetup.status).toBe(200);
        const setupCfg = ((await okSetup.json()) as {
          config: { projects: Array<{ slug: string; worktreeSetup?: { symlinkFiles: string[]; setupCommand: string } }> };
        }).config;
        const webApp = setupCfg.projects.find((p) => p.slug === "web-app");
        expect(webApp?.worktreeSetup?.symlinkFiles).toEqual([".env.local"]);
        expect(webApp?.worktreeSetup?.setupCommand).toBe("npm ci");

        // v0.7.0: project auto-onboard endpoint + wave create/list/filter/cancel
        writeFileSync(join(newProjDir, "package-lock.json"), "{}\n");
        const onboardRes = await fetch(`${server.url}/api/projects/web-app/onboard`, {
          method: "POST",
          headers: jsonAuth,
          body: JSON.stringify({ apply: false }),
        });
        expect(onboardRes.status).toBe(200);
        const onboardBody = (await onboardRes.json()) as {
          ok: boolean;
          report: { packageManager: string };
        };
        expect(onboardBody.ok).toBe(true);
        expect(onboardBody.report.packageManager).toBe("npm");

        const waveRes = await fetch(`${server.url}/api/waves`, {
          method: "POST",
          headers: jsonAuth,
          body: JSON.stringify({
            waveId: "api-wave-1",
            tasks: [
              { key: "first", projectSlug: "general", title: "Step one" },
              { key: "second", projectSlug: "general", title: "Step two", dependsOn: ["first"] },
            ],
          }),
        });
        expect(waveRes.status).toBe(201);
        const filteredWave = await fetch(`${server.url}/api/tasks?wave=api-wave-1`, { headers: auth });
        expect(((await filteredWave.json()) as { tasks: unknown[] }).tasks).toHaveLength(2);
        const wavesList = await fetch(`${server.url}/api/waves`, { headers: auth });
        expect(((await wavesList.json()) as { waves: Array<{ waveId: string }> }).waves.some((w) => w.waveId === "api-wave-1")).toBe(true);
        const cancelWaveRes = await fetch(`${server.url}/api/waves/api-wave-1/cancel`, { method: "POST", headers: auth });
        expect(cancelWaveRes.status).toBe(200);
        expect(((await cancelWaveRes.json()) as { wave: { finished: boolean } }).wave.finished).toBe(true);
      } finally {
        rmSync(newProjDir, { recursive: true, force: true });
      }

      // 3. POST / DELETE /api/permissions/rules
      const addRule = await fetch(`${server.url}/api/permissions/rules`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ kind: "allowedReadPaths", value: projectDir }),
      });
      expect(addRule.status).toBe(200);
      expect(liveConfig.guardrails.allowedReadPaths).toContain(projectDir);

      const rmRule = await fetch(`${server.url}/api/permissions/rules`, {
        method: "DELETE",
        headers: jsonAuth,
        body: JSON.stringify({ kind: "allowedReadPaths", value: projectDir }),
      });
      expect(rmRule.status).toBe(200);
      expect(liveConfig.guardrails.allowedReadPaths).not.toContain(projectDir);

      // 4. GET /api/permissions/audit redacts secrets
      const auditRes = await fetch(`${server.url}/api/permissions/audit`, { headers: auth });
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { entries: Array<{ source: string; decision: string; reason: string }> };
      expect(auditBody.entries.length).toBe(2);
      expect(JSON.stringify(auditBody)).not.toContain("super-secret-value-xyz");
      expect(JSON.stringify(auditBody)).toContain("[REDACTED]");

      // 5. POST /api/mcp/:name/toggle
      const mcpOff = await fetch(`${server.url}/api/mcp/docs/toggle`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ enabled: false }),
      });
      expect(mcpOff.status).toBe(200);
      expect(liveConfig.mcpServers[0]?.enabled).toBe(false);

      // 6. GET /api/cron + pause/resume
      const cronList = await fetch(`${server.url}/api/cron`, { headers: auth });
      expect(cronList.status).toBe(200);
      expect(((await cronList.json()) as { jobs: Array<{ id: string }> }).jobs[0]?.id).toBe("nightly-check");
      const cronPause = await fetch(`${server.url}/api/cron/nightly-check/pause`, { method: "POST", headers: auth });
      expect(cronPause.status).toBe(200);
      expect(liveConfig.cronJobs[0]?.paused).toBe(true);
      const cronResume = await fetch(`${server.url}/api/cron/nightly-check/resume`, { method: "POST", headers: auth });
      expect(cronResume.status).toBe(200);
      expect(liveConfig.cronJobs[0]?.paused).toBeFalsy();

      const cronAdd = await fetch(`${server.url}/api/cron`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ id: "ui-job", schedule: "30m", kind: "script", text: "echo hi" }),
      });
      expect(cronAdd.status).toBe(201);
      expect(liveConfig.cronJobs.some((j) => j.id === "ui-job")).toBe(true);
      const cronDel = await fetch(`${server.url}/api/cron/ui-job`, { method: "DELETE", headers: auth });
      expect(cronDel.status).toBe(200);
      expect(liveConfig.cronJobs.some((j) => j.id === "ui-job")).toBe(false);

      // 7. GET/PUT /api/memory (with char budget enforcement)
      const memList = await fetch(`${server.url}/api/memory`, { headers: auth });
      expect(memList.status).toBe(200);
      const memFiles = ((await memList.json()) as { files: Array<{ target: string }> }).files;
      expect(memFiles.map((f) => f.target)).toEqual(["soul", "user", "memory", "project:alpha", "project:web-app"]);

      const memPut = await fetch(`${server.url}/api/memory`, {
        method: "PUT",
        headers: jsonAuth,
        body: JSON.stringify({ target: "memory", content: "- Repo uses bun test.\n- Updated in Studio.\n" }),
      });
      expect(memPut.status).toBe(200);

      const memOver = await fetch(`${server.url}/api/memory`, {
        method: "PUT",
        headers: jsonAuth,
        body: JSON.stringify({ target: "memory", content: "x".repeat(50_000) }),
      });
      expect(memOver.status).toBe(400);

      // 8. GET /api/skills + pin/unpin/disable/enable
      const skillsRes = await fetch(`${server.url}/api/skills`, { headers: auth });
      expect(skillsRes.status).toBe(200);
      const skillsSnap = (await skillsRes.json()) as { skills: Array<{ id: string; pinned: boolean; disabled: boolean }> };
      expect(skillsSnap.skills.some((s) => s.id === "profile/test-skill")).toBe(true);

      const pinRes = await fetch(`${server.url}/api/skills/${encodeURIComponent("profile/test-skill")}/pin`, {
        method: "POST",
        headers: auth,
      });
      expect(pinRes.status).toBe(200);
      const disRes = await fetch(`${server.url}/api/skills/${encodeURIComponent("profile/test-skill")}/disable`, {
        method: "POST",
        headers: auth,
      });
      expect(disRes.status).toBe(200);
      expect(liveConfig.skills.disabled).toContain("profile/test-skill");

      // 9. GET /api/search finds tasks & facts
      const searchRes = await fetch(`${server.url}/api/search?q=studio`, { headers: auth });
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as { hits: Array<{ kind: string }> };
      expect(searchBody.hits.length).toBeGreaterThanOrEqual(2);

      // 10. GET /api/logs redacts secrets
      const logsRes = await fetch(`${server.url}/api/logs?lines=50`, { headers: auth });
      expect(logsRes.status).toBe(200);
      const logsJson = JSON.stringify(await logsRes.json());
      expect(logsJson).toContain("line 3 ready");
      expect(logsJson).not.toContain("super-secret-value-xyz");
      expect(logsJson).toContain("[REDACTED]");

      // 11. POST /api/uploads + GET /api/media security (allows inbox image, blocks outside/symlink escape)
      const upRes = await fetch(`${server.url}/api/uploads`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          name: "screenshot.png",
          mimeType: "image/png",
          dataBase64: makePngBytes().toString("base64"),
        }),
      });
      expect(upRes.status).toBe(201);
      const uploaded = ((await upRes.json()) as { attachment: { path: string; kind: string } }).attachment;
      expect(uploaded.kind).toBe("image");

      const mediaOk = await fetch(
        `${server.url}/api/media?path=${encodeURIComponent(uploaded.path)}&token=${encodeURIComponent(TOKEN)}`,
      );
      expect(mediaOk.status).toBe(200);
      expect(mediaOk.headers.get("content-type")).toBe("image/png");
      expect(mediaOk.headers.get("x-content-type-options")).toBe("nosniff");

      // Symlink inside inbox pointing outside allowed roots must be rejected (403)
      const outsideDir = mkdtempSync(join(tmpdir(), "herald-outside-"));
      // Wait: tmpdir() is allowed; point to a real non-image or /etc/hosts via fake .png symlink
      const escapeLink = join(home, "inbox", "escape.png");
      symlinkSync("/etc/hosts", escapeLink);
      const mediaEscape = await fetch(
        `${server.url}/api/media?path=${encodeURIComponent(escapeLink)}&token=${encodeURIComponent(TOKEN)}`,
      );
      expect(mediaEscape.status).toBe(403);
      rmSync(outsideDir, { recursive: true, force: true });

      // 12. GET /api/tasks/:id returns metrics
      const detailRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(task.id)}`, { headers: auth });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { metrics: { judgeRounds: number; supervisorAllow: number } };
      expect(detail.metrics.judgeRounds).toBe(1);
      expect(detail.metrics.supervisorAllow).toBe(1);

      // 13. CLI `herald permissions audit` (text + --json, redacted, allowed under worker role)
      const ioText = makeCliIO();
      ioText.env.HERALD_ROLE = "worker";
      expect(await runCli(["--home", home, "permissions", "audit", "--task", task.id], ioText)).toBe(0);
      expect(ioText.out()).toContain("[supervisor:allow]");
      expect(ioText.out()).toContain("[approval:approved]");
      expect(ioText.out()).not.toContain("super-secret-value-xyz");

      const ioJson = makeCliIO();
      expect(await runCli(["--home", home, "permissions", "audit", "--json", "--limit", "10"], ioJson)).toBe(0);
      const cliAudit = JSON.parse(ioJson.out()) as { entries: Array<{ decision: string }> };
      expect(cliAudit.entries.length).toBe(2);

      // 14. Explicit branchName on REST POST /api/tasks, POST /api/waves, and WS task.create
      const explicitTaskRes = await fetch(`${server.url}/api/tasks`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          projectSlug: "alpha",
          title: "Explicit branch task",
          branchName: "PROJ-123_fix/auth-forms-method-post",
        }),
      });
      expect(explicitTaskRes.status).toBe(201);
      const explicitTaskBody = (await explicitTaskRes.json()) as { task: { branchName: string | null } };
      expect(explicitTaskBody.task.branchName).toBe("PROJ-123_fix/auth-forms-method-post");

      const defaultBranchTaskRes = await fetch(`${server.url}/api/tasks`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({ projectSlug: "alpha", title: "Implicit branch task" }),
      });
      expect(defaultBranchTaskRes.status).toBe(201);
      expect(((await defaultBranchTaskRes.json()) as { task: { branchName: string | null } }).task.branchName).toBeNull();

      for (const badBranch of ["", "   ", "main", "master", "MAIN", "origin/main", "refs/heads/master", 123]) {
        const badRes = await fetch(`${server.url}/api/tasks`, {
          method: "POST",
          headers: jsonAuth,
          body: JSON.stringify({ projectSlug: "alpha", title: "Bad branch", branchName: badBranch }),
        });
        expect(badRes.status).toBe(400);
      }

      const waveWithBranchRes = await fetch(`${server.url}/api/waves`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          waveId: "api-wave-branch",
          tasks: [
            {
              key: "first",
              projectSlug: "alpha",
              title: "Wave explicit branch",
              branchName: "feat/custom-branch",
            },
            { key: "second", projectSlug: "alpha", title: "Wave default branch", dependsOn: ["first"] },
          ],
        }),
      });
      expect(waveWithBranchRes.status).toBe(201);
      const waveWithBranchBody = (await waveWithBranchRes.json()) as {
        tasks: Array<{ title: string; branchName: string | null }>;
      };
      expect(waveWithBranchBody.tasks.find((t) => t.title === "Wave explicit branch")?.branchName).toBe(
        "feat/custom-branch",
      );
      expect(waveWithBranchBody.tasks.find((t) => t.title === "Wave default branch")?.branchName).toBeNull();

      const badWaveBranchRes = await fetch(`${server.url}/api/waves`, {
        method: "POST",
        headers: jsonAuth,
        body: JSON.stringify({
          waveId: "api-wave-branch-bad",
          tasks: [{ key: "bad", projectSlug: "alpha", title: "Bad wave branch", branchName: "origin/main" }],
        }),
      });
      expect(badWaveBranchRes.status).toBe(400);

      // WebSocket task.create frame: success with explicit branch, fallback when omitted, error frame on main/blank.
      const wsUrl = `${server.url.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(TOKEN)}`;
      const wsFrames = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const received: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for ws task.create responses"));
        }, 5000);
        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "task.create",
              projectSlug: "alpha",
              title: "WS explicit branch",
              branchName: "PROJ-123_fix/auth-forms-method-post",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "task.create",
              projectSlug: "alpha",
              title: "WS default branch",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "task.create",
              projectSlug: "alpha",
              title: "WS bad main branch",
              branchName: "origin/main",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "task.create",
              projectSlug: "alpha",
              title: "WS blank branch",
              branchName: "   ",
            }),
          );
        };
        ws.onmessage = (ev) => {
          const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (frame.type === "result" || frame.type === "error") {
            received.push(frame);
            if (received.length === 4) {
              clearTimeout(timer);
              ws.close();
              resolve(received);
            }
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("websocket error"));
        };
      });
      expect(wsFrames[0]).toMatchObject({
        type: "result",
        result: { ok: true, task: { title: "WS explicit branch", branchName: "PROJ-123_fix/auth-forms-method-post" } },
      });
      expect(wsFrames[1]).toMatchObject({
        type: "result",
        result: { ok: true, task: { title: "WS default branch", branchName: null } },
      });
      expect(wsFrames[2]?.type).toBe("error");
      expect(String(wsFrames[2]?.error ?? "")).toMatch(/default-looking/i);
      expect(wsFrames[3]?.type).toBe("error");
      expect(String(wsFrames[3]?.error ?? "")).toMatch(/must not be empty/i);
    } finally {
      await server.close();
      await orch.stop();
      db.close();
      cleanup();
    }
  });

  test("POST /api/upgrade enforces auth, runs noRestart upgrade, writes upgrade-pending.json, schedules deferred restart, and blocks concurrent calls", async () => {
    const { home, cleanup } = makeTempHome();
    const db = openDatabase(join(home, "hub.db"));
    const liveConfig: AppConfig = loadConfig(home).config;
    const orch = new HubOrchestrator({
      db,
      config: liveConfig,
      secrets: [TOKEN],
      runnerFactory: () => {
        throw new Error("no ACP in upgrade api test");
      },
    });

    const upgradeCalls: RunUpgradeOptions[] = [];
    const restartCalls: DeferredRestartOptions[] = [];
    const slowGate: { release: (() => void) | null } = { release: null };
    let slowMode = false;

    const api = buildDaemonWsApi({
      homeDir: home,
      db,
      orchestrator: orch,
      getConfig: () => liveConfig,
      getSecrets: () => ({}),
      getSecretValues: () => [TOKEN],
      getScheduler: () => null,
      reloadConfig: () => ({
        ok: true,
        reloaded: [],
        mcpCount: 0,
        projectCount: 1,
        cron: { ok: true, count: 0, added: [], removed: [], updated: [] },
      }),
      reloadCron: () => ({ ok: true, count: 0, added: [], removed: [], updated: [] }),
      osHomeDir: home,
      runUpgradeImpl: async (opts = {}) => {
        upgradeCalls.push(opts);
        if (slowMode) {
          await new Promise<void>((resolve) => {
            slowGate.release = resolve;
          });
        }
        return {
          ok: true,
          status: "upgraded",
          method: "homebrew",
          current: "0.19.0",
          latest: "0.20.0",
          target: "0.20.0",
          restarted: false,
          message: "Upgraded herald via Homebrew: v0.19.0 -> v0.20.0.",
        };
      },
      scheduleDeferredRestart: (opts) => {
        restartCalls.push(opts);
        return {
          delayMs: opts.delayMs ?? 1500,
          cancel: () => {},
          promise: Promise.resolve({ ok: true, strategy: "launchd-kickstart" }),
        };
      },
    });

    const server = await startWsServer({
      port: 0,
      token: TOKEN,
      orchestrator: orch,
      db,
      api,
    });
    const auth = { authorization: `Bearer ${TOKEN}` };

    try {
      // Unauthenticated -> 401; wrong method -> 405
      expect((await fetch(`${server.url}/api/upgrade`, { method: "POST" })).status).toBe(401);
      expect((await fetch(`${server.url}/api/upgrade`, { headers: auth })).status).toBe(405);

      // Happy path -> runs with noRestart: true, writes 0600 upgrade-pending.json, schedules ~1500ms restart
      const res = await fetch(`${server.url}/api/upgrade`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        status: string;
        current: string;
        target: string;
        restartScheduled: boolean;
        restartDelayMs: number;
      };
      expect(body.ok).toBe(true);
      expect(body.status).toBe("upgraded");
      expect(body.restartScheduled).toBe(true);
      expect(body.restartDelayMs).toBe(1500);
      expect(upgradeCalls).toHaveLength(1);
      expect(upgradeCalls[0]?.noRestart).toBe(true);

      const receiptPath = upgradePendingPath(home);
      expect(existsSync(receiptPath)).toBe(true);
      expect(statSync(receiptPath).mode & 0o777).toBe(0o600);
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        fromVersion: string;
        toVersion: string;
        requestedAt: string;
      };
      expect(receipt.fromVersion).toBe("0.19.0");
      expect(receipt.toVersion).toBe("0.20.0");
      expect(typeof receipt.requestedAt).toBe("string");

      expect(restartCalls).toHaveLength(1);
      expect(restartCalls[0]?.homeDir).toBe(home);
      expect(restartCalls[0]?.profile).toBe("studio-test");
      expect(restartCalls[0]?.delayMs).toBe(1500);

      // Concurrent POST /api/upgrade while one is in flight -> 409
      slowMode = true;
      const firstPromise = fetch(`${server.url}/api/upgrade`, { method: "POST", headers: auth });
      await new Promise((r) => setTimeout(r, 20));
      const secondRes = await fetch(`${server.url}/api/upgrade`, { method: "POST", headers: auth });
      expect(secondRes.status).toBe(409);
      const secondBody = (await secondRes.json()) as { alreadyInProgress?: boolean };
      expect(secondBody.alreadyInProgress).toBe(true);
      slowGate.release?.();
      expect((await firstPromise).status).toBe(200);
    } finally {
      await server.close();
      await orch.stop();
      db.close();
      cleanup();
    }
  });
});

// Keep schema import used
void appConfigSchema;
