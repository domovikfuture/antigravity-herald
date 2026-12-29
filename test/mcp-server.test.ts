import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { openDatabase } from "../src/db";
import { appConfigSchema } from "../src/config";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { startWsServer } from "../src/channels/ws-server";
import { createHeraldMcpHandler, HERALD_MCP_TOOLS, runHeraldMcpServer } from "../src/mcp-server";

describe("herald mcp serve", () => {
  test("handles initialize, tools/list, tools/call against live ws-server, and error codes", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "mcp-test", projects: [{ slug: "web", paths: ["/tmp"] }] });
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
      token: "mcp-secret-tok",
      orchestrator: orch,
      db,
      api: {
        getConfigSnapshot: () => ({
          profile: "mcp-test",
          version: "0.9.0",
          executionMode: "gated",
          models: { hub: "", worker: "", complexWorker: "", workerFallback: [], judge: "", reflector: "", curator: "" },
          availableModels: [],
          guardrails: cfg.guardrails,
          projects: [{ slug: "web", name: "web", defaultBranch: "main", paths: ["/tmp"], prMode: "none" }],
          mcpServers: [],
          skillsEnabled: true,
        }),
        search: (q) => [{ kind: "facts", id: "f1", title: "Repo fact", excerpt: `matched ${q}` }],
      },
      meta: { profile: "mcp-test", version: "0.9.0", executionMode: "gated", models: { hub: "", worker: "", judge: "" }, telegramEnabled: false, projects: [{ slug: "web", name: "web", defaultBranch: "main" }] },
    });

    try {
      const handle = createHeraldMcpHandler({
        homeDir: "/tmp/nonexistent-herald-home",
        baseUrl: `http://127.0.0.1:${ws.port}`,
        token: "mcp-secret-tok",
      });

      const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
      expect((init as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("herald");

      // Notification returns null
      expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();

      const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      expect((list as { result: { tools: unknown[] } }).result.tools.length).toBe(HERALD_MCP_TOOLS.length);

      // List projects
      const projects = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "herald_list_projects", arguments: {} } });
      expect(JSON.stringify(projects)).toContain("web");

      // Create task & list tasks
      const created = await handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "herald_create_task", arguments: { title: "MCP Task", project: "web" } },
      });
      expect(JSON.stringify(created)).toContain("MCP Task");

      const tasks = await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "herald_list_tasks", arguments: { project: "web" } } });
      expect(JSON.stringify(tasks)).toContain("MCP Task");

      // Search memory
      const search = await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "herald_search_memory", arguments: { query: "oauth" } } });
      expect(JSON.stringify(search)).toContain("matched oauth");

      // Unknown method -> -32601
      const badMethod = await handle({ jsonrpc: "2.0", id: 7, method: "nope/foo" });
      expect((badMethod as { error: { code: number } }).error.code).toBe(-32601);
    } finally {
      await ws.close();
      db.close();
    }
  });

  test("stdio loop returns clean JSON-RPC only, -32700 on invalid JSON, and isError when daemon is down", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuf = "";
    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
    });

    const serverPromise = runHeraldMcpServer({
      homeDir: "/tmp/no-such-herald-home-xyz",
      baseUrl: "http://127.0.0.1:1",
      token: "tok",
      input,
      output,
    });

    input.write("not json\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "herald_list_waves", arguments: {} } }) + "\n");
    input.end();

    await serverPromise;
    const lines = outBuf.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.length).toBe(3);
    expect((lines[0]?.error as { code: number }).code).toBe(-32700);
    expect(lines[1]?.id).toBe(1);
    expect((lines[2]?.result as { isError?: boolean }).isError).toBe(true);
  });
});
