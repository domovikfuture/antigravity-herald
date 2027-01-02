import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { appConfigSchema } from "../src/config";
import { HubOrchestrator } from "../src/hub/orchestrator";
import type { AgentRunner } from "../src/acp/runner";
import {
  startWsServer,
  type ConfigReloadResult,
  type WsServerMeta,
} from "../src/channels/ws-server";

const tempDirs: string[] = [];

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), "herald-ws-"));
  tempDirs.push(dir);
  return openDatabase(join(dir, "hub.db"));
}

function makeOrchestrator(db: ReturnType<typeof openDatabase>) {
  const fakeRunner: AgentRunner = {
    async startSession() {
      return {
        sessionId: "s1",
        agentCapabilities: {},
        loadSessionSupported: false,
        systemPromptAppendSupported: false,
      };
    },
    async loadSession(sessionId) {
      return {
        sessionId,
        agentCapabilities: {},
        loadSessionSupported: false,
        systemPromptAppendSupported: false,
      };
    },
    async sendPrompt(sessionId) {
      return { sessionId, stopReason: "end_turn", text: "ok", cancelled: false };
    },
    async cancel() {},
    async closeSession() {},
    async close() {},
  };
  return new HubOrchestrator({
    db,
    config: appConfigSchema.parse({}),
    secrets: [],
    runnerFactory: () => fakeRunner,
  });
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ws-server POST /api/reload and dynamic getMeta", () => {
  const TOKEN = "test_ws_token_for_reload";

  test("enforces auth (401), method (405), and 501 when reloadConfig is omitted", async () => {
    const db = makeDb();
    const orch = makeOrchestrator(db);
    const server = await startWsServer({ port: 0, token: TOKEN, orchestrator: orch, db });
    try {
      const noAuth = await fetch(`${server.url}/api/reload`, { method: "POST" });
      expect(noAuth.status).toBe(401);

      const badMethod = await fetch(`${server.url}/api/reload`, {
        method: "GET",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(badMethod.status).toBe(405);

      const unavailable = await fetch(`${server.url}/api/reload`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(unavailable.status).toBe(501);
    } finally {
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("returns 200 on ok reload, 400 on rejected reload, updates getMeta(), and keeps /api/cron/reload", async () => {
    const db = makeDb();
    const orch = makeOrchestrator(db);
    let currentMeta: WsServerMeta = {
      profile: "default",
      version: "0.4.0",
      executionMode: "gated",
      models: { hub: "gemini-4-hydrogen-low", worker: "gemini-4-hydrogen-medium", judge: "gemini-4-hydrogen-medium" },
      telegramEnabled: false,
      mcpCount: 0,
      projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "main" }],
    };
    let shouldFail = false;

    const server = await startWsServer({
      port: 0,
      token: TOKEN,
      orchestrator: orch,
      db,
      getMeta: () => currentMeta,
      reloadCron: () => ({ ok: true, count: 1, added: ["j1"], removed: [], updated: [] }),
      reloadConfig: (): ConfigReloadResult => {
        if (shouldFail) return { ok: false, error: "invalid config.json" };
        currentMeta = {
          ...currentMeta,
          models: { ...currentMeta.models, hub: "gemini-4-hydrogen-high" },
          mcpCount: 2,
          projects: [
            { slug: "alpha", name: "Alpha", defaultBranch: "main" },
            { slug: "beta", name: "Beta", defaultBranch: "develop" },
          ],
        };
        return {
          ok: true,
          reloaded: ["config", "models", "projects", "mcp", "cron"],
          mcpCount: 2,
          projectCount: 2,
          cron: { ok: true, count: 1, added: ["j1"], removed: [], updated: [] },
        };
      },
    });

    try {
      const statusBefore = (await (
        await fetch(`${server.url}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } })
      ).json()) as { models: { hub: string }; mcpCount: number; projects: Array<{ slug: string }> };
      expect(statusBefore.models.hub).toBe("gemini-4-hydrogen-low");
      expect(statusBefore.mcpCount).toBe(0);
      expect(statusBefore.projects.map((p) => p.slug)).toEqual(["alpha"]);

      // Rejected reload -> 400, zero meta mutation.
      shouldFail = true;
      const badReload = await fetch(`${server.url}/api/reload`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(badReload.status).toBe(400);
      expect(await badReload.json()).toEqual({ ok: false, error: "invalid config.json" });

      const statusAfterFail = (await (
        await fetch(`${server.url}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } })
      ).json()) as { models: { hub: string }; mcpCount: number; projects: Array<{ slug: string }> };
      expect(statusAfterFail.models.hub).toBe("gemini-4-hydrogen-low");
      expect(statusAfterFail.projects.map((p) => p.slug)).toEqual(["alpha"]);

      // Valid reload -> 200, getMeta reflects new values immediately.
      shouldFail = false;
      const okReload = await fetch(`${server.url}/api/reload`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(okReload.status).toBe(200);
      expect(await okReload.json()).toMatchObject({
        ok: true,
        reloaded: ["config", "models", "projects", "mcp", "cron"],
        mcpCount: 2,
        projectCount: 2,
      });

      const statusAfter = (await (
        await fetch(`${server.url}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } })
      ).json()) as { models: { hub: string }; mcpCount: number; projects: Array<{ slug: string }> };
      expect(statusAfter.models.hub).toBe("gemini-4-hydrogen-high");
      expect(statusAfter.mcpCount).toBe(2);
      expect(statusAfter.projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

      // Newly reloaded project is accepted by POST /api/tasks.
      const createTaskRes = await fetch(`${server.url}/api/tasks`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "New project task", projectSlug: "beta" }),
      });
      expect(createTaskRes.status).toBe(201);

      // Legacy /api/cron/reload continues working unchanged.
      const cronRes = await fetch(`${server.url}/api/cron/reload`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(cronRes.status).toBe(200);
      expect(await cronRes.json()).toMatchObject({ ok: true, count: 1, added: ["j1"] });
    } finally {
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("fallback GET /api/tasks/:id/diff uses dynamic getMeta() projects instead of stale startup meta", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-ws-diff-meta-"));
    tempDirs.push(repo);
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    git(["init", "--initial-branch=main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.invalid"]);
    Bun.write(join(repo, "a.txt"), "base\n");
    git(["add", "a.txt"]);
    git(["commit", "-m", "chore: base"]);
    git(["checkout", "-b", "develop"]);
    await Bun.write(join(repo, "a.txt"), "develop-change\n");
    git(["add", "a.txt"]);
    git(["commit", "-m", "feat: dev"]);

    const db = makeDb();
    const orch = makeOrchestrator(db);
    let currentMeta: WsServerMeta = {
      profile: "default",
      version: "0.4.0",
      executionMode: "gated",
      models: { hub: "h", worker: "w", judge: "j" },
      telegramEnabled: false,
      projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "main" }],
    };
    const server = await startWsServer({
      port: 0,
      token: TOKEN,
      orchestrator: orch,
      db,
      meta: currentMeta,
      getMeta: () => currentMeta,
    });
    try {
      const { createTask, attachTaskWorkspace } = await import("../src/kanban/state");
      const task = createTask(db, { title: "Meta diff", body: "", projectSlug: "alpha", workflow: "gated" });
      attachTaskWorkspace(db, task.id, { workspacePath: repo, branchName: "develop", baseCommit: "HEAD" });

      // Reload meta to change alpha's defaultBranch to "develop"
      currentMeta = {
        ...currentMeta,
        projects: [{ slug: "alpha", name: "Alpha", defaultBranch: "develop" }],
      };
      const res = await fetch(`${server.url}/api/tasks/${task.id}/diff`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { available: boolean; baseBranch: string };
      expect(body.available).toBe(true);
      expect(body.baseBranch).toBe("develop");
    } finally {
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("POST /api/approvals/:id validates scope and GET /api/status enriches pendingApprovals", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      projects: [{ slug: "alpha", paths: ["/tmp/alpha"], defaultBranch: "main" }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => ({
        startSession: async () => ({
          sessionId: "s1",
          agentCapabilities: {},
          loadSessionSupported: false,
          systemPromptAppendSupported: false,
        }),
        loadSession: async (id) => ({
          sessionId: id,
          agentCapabilities: {},
          loadSessionSupported: false,
          systemPromptAppendSupported: false,
        }),
        sendPrompt: async () => ({ sessionId: "s1", stopReason: "end_turn", text: "ok", cancelled: false }),
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
    });
    const server = await startWsServer({ port: 0, token: TOKEN, orchestrator: orch, db });
    try {
      const pending = orch.approvalBroker.register({
        taskId: null,
        title: "mcp__docs__search",
        kind: "tool",
        preview: "search docs",
        reason: "MCP policy requires approval (*)",
        suggestedRule: { kind: "mcp_tool", key: "docs:search" },
      });

      const statusRes = await fetch(`${server.url}/api/status`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        pendingApprovals: Array<{
          id: string;
          reason?: string;
          suggestedRule?: { kind: string; key: string };
        }>;
      };
      const enriched = statusBody.pendingApprovals.find((a) => a.id === pending.approvalId);
      expect(enriched?.reason).toBe("MCP policy requires approval (*)");
      expect(enriched?.suggestedRule).toEqual({ kind: "mcp_tool", key: "docs:search" });

      // Invalid scope -> 400 invalid_scope.
      const badScope = await fetch(`${server.url}/api/approvals/${pending.approvalId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ allow: true, scope: "forever" }),
      });
      expect(badScope.status).toBe(400);
      expect(await badScope.json()).toEqual({ error: "invalid_scope" });

      // Valid scope -> 200 with propagated scope.
      const goodScope = await fetch(`${server.url}/api/approvals/${pending.approvalId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ allow: true, source: "cli", scope: "session" }),
      });
      expect(goodScope.status).toBe(200);
      expect(await goodScope.json()).toMatchObject({ ok: true, scope: "session" });
    } finally {
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("GET /api/usage enforces auth/method and serves structured quota snapshot with refresh flag", async () => {
    const db = openDatabase(":memory:");
    const orch = makeOrchestrator(db);
    const seenForces: boolean[] = [];
    const server = await startWsServer({
      port: 0,
      token: TOKEN,
      orchestrator: orch,
      db,
      getUsage: async (o) => {
        seenForces.push(o?.force === true);
        return {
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
          ],
          raw: "Gemini Models\tFive Hour Limit Remaining\t60%\t2026-12-28T22:53:13Z",
        };
      },
    });
    try {
      expect((await fetch(`${server.url}/api/usage`)).status).toBe(401);
      expect(
        (
          await fetch(`${server.url}/api/usage`, {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}` },
          })
        ).status,
      ).toBe(405);

      const res1 = await fetch(`${server.url}/api/usage`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res1.status).toBe(200);
      expect(await res1.json()).toMatchObject({
        ok: true,
        entries: [{ group: "Gemini Models", windowKind: "five_hour", remainingPercent: 60 }],
      });

      const res2 = await fetch(`${server.url}/api/usage?refresh=1`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res2.status).toBe(200);
      expect(seenForces).toEqual([false, true]);
    } finally {
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("DEFAULT_HTTP_IDLE_TIMEOUT_SEC exceeds Bun's 10s default so slow /api/usage and /api/doctor calls complete", async () => {
    const { DEFAULT_HTTP_IDLE_TIMEOUT_SEC } = await import("../src/channels/ws-server");
    expect(DEFAULT_HTTP_IDLE_TIMEOUT_SEC).toBeGreaterThanOrEqual(60);
    expect(DEFAULT_HTTP_IDLE_TIMEOUT_SEC).toBeLessThanOrEqual(255);
  });

  test("WS clients receive approval_resolved events when approvals settle via HTTP API", async () => {
    const db = openDatabase(":memory:");
    const orch = makeOrchestrator(db);
    const server = await startWsServer({ port: 0, token: TOKEN, orchestrator: orch, db });
    const received: Array<{ type: string; event?: Record<string, unknown> }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws failed to open"));
      });
      ws.onmessage = (ev) => {
        received.push(JSON.parse(String(ev.data)) as { type: string; event?: Record<string, unknown> });
      };

      const pending = orch.approvalBroker.register({
        taskId: null,
        title: "Run command",
        kind: "tool",
        preview: "echo hi",
      });
      const res = await fetch(`${server.url}/api/approvals/${pending.approvalId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ allow: true, source: "web", scope: "session" }),
      });
      expect(res.status).toBe(200);

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (received.some((f) => f.type === "event" && f.event?.type === "approval_resolved")) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const frame = received.find((f) => f.type === "event" && f.event?.type === "approval_resolved");
      expect(frame?.event).toEqual({
        type: "approval_resolved",
        approvalId: pending.approvalId,
        allowed: true,
        resolvedBy: "web",
        scope: "session",
        taskId: null,
      });
    } finally {
      ws.close();
      await server.close();
      await orch.stop();
      db.close();
    }
  });

  test("surfaces supervisorReason and sessionOnly suggestedRule in WS approval_needed event and GET /api/status", async () => {
    const db = openDatabase(":memory:");
    const orch = makeOrchestrator(db);
    const server = await startWsServer({ port: 0, token: TOKEN, orchestrator: orch, db });
    const received: Array<{ type: string; event?: Record<string, unknown> }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws failed to open"));
      });
      ws.onmessage = (ev) => {
        received.push(JSON.parse(String(ev.data)) as { type: string; event?: Record<string, unknown> });
      };

      const pending = orch.approvalBroker.register({
        taskId: null,
        title: "run_shell_command",
        kind: "tool",
        preview: "ssh root@192.0.2.10 'docker ps'",
        reason: "Escalated by hub (Connects to prod host via SSH) · Remote/network command (ssh)",
        supervisorReason: "Connects to prod host via SSH",
        suggestedRule: {
          kind: "command_prefix",
          pattern: "^ssh.*root@192\\.0\\.2\\.10(?:\\s|$)",
          label: "ssh root@192.0.2.10",
          sessionOnly: true,
        },
      });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (received.some((f) => f.type === "event" && f.event?.type === "approval_needed")) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const wsEvent = received.find((f) => f.type === "event" && f.event?.type === "approval_needed")?.event as {
        approval?: { approvalId?: string; supervisorReason?: string; suggestedRule?: { sessionOnly?: boolean; label?: string } };
      };
      expect(wsEvent?.approval?.approvalId).toBe(pending.approvalId);
      expect(wsEvent?.approval?.supervisorReason).toBe("Connects to prod host via SSH");
      expect(wsEvent?.approval?.suggestedRule?.sessionOnly).toBe(true);

      const statusRes = await fetch(`${server.url}/api/status`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        hubSession?: {
          sessionId: string | null;
          messageCount: number;
          startedAt: number | null;
          ageSec: number | null;
          recommendReset: boolean;
        } | null;
        pendingApprovals: Array<{ id: string; supervisorReason?: string; suggestedRule?: { sessionOnly?: boolean } }>;
      };
      expect(statusBody.hubSession).toEqual({
        sessionId: null,
        messageCount: 0,
        startedAt: null,
        ageSec: null,
        recommendReset: false,
      });
      const entry = statusBody.pendingApprovals.find((a) => a.id === pending.approvalId);
      expect(entry?.supervisorReason).toBe("Connects to prod host via SSH");
      expect(entry?.suggestedRule?.sessionOnly).toBe(true);
    } finally {
      ws.close();
      await server.close();
      await orch.stop();
      db.close();
    }
  });
});
