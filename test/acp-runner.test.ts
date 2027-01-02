import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { buildSafeAcpEnv } from "../src/acp/env";
import type { GuardrailsConfig } from "../src/config";
import {
  AcpError,
  AcpQuotaError,
  AcpTurnError,
  AgyAcpRunner,
  isAuthRequiredError,
  isQuotaErrorValue,
  isQuotaTurnText,
  modelToSessionConfigChanges,
  type AcpPermissionRequest,
  type AcpTurnEvent,
  type PromptBlock,
} from "../src/acp/runner";
import { MAX_IMAGE_PROMPT_BYTES } from "../src/media";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

/** Guardrails mirrored from the permissions test suite. */
const baseGuardrails: GuardrailsConfig = {
  mode: "workspace",
  sandbox: "off",
  autoAllowReadInsideWorkspace: true,
  autoAllowSafeTools: ["read_file", "grep_search", "find_by_name"],
  allowedReadPaths: [],
  allowCommandPatterns: [],
  mcpPolicy: {},
  requireApprovalPatterns: [
    "git\\s+push.*\\b(main|master)\\b",
    "prisma\\s+migrate\\s+reset",
    "DROP\\s+(TABLE|DATABASE)",
  ],
  denyPatterns: ["--no-verify", "git\\s+push\\s+.*--force"],
  supervisor: { timeoutSec: 20 },
};

const tempDirs: string[] = [];
const runners: AgyAcpRunner[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-acp-"));
  tempDirs.push(dir);
  return dir;
}

type MockLogLine = { method: string; params: any };

function readLogLines(logFile: string): MockLogLine[] {
  try {
    return readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as MockLogLine);
  } catch {
    return [];
  }
}

interface TestScope {
  runner: AgyAcpRunner;
  root: string;
  dir: string;
  logFile: string;
}

/** Spawns a fresh temp scope with a runner wired to the offline mock server. */
function makeTestScope(extra: Partial<Omit<AgyAcpRunnerOptionsCtor, "env">> & { env?: Record<string, string> } = {}): TestScope {
  const dir = makeTempDir();
  const root = makeTempDir();
  const logFile = join(dir, "mock.log");
  const { env: extraEnv, ...rest } = extra;
  const runner = new AgyAcpRunner({
    command: [process.execPath, "run", join(import.meta.dir, "fixtures", "mock-acp-server.ts")],
    guardrails: baseGuardrails,
    workspaceRoot: root,
    secretValues: [],
    env: {
      ...buildSafeAcpEnv(),
      MOCK_ACP_LOG_FILE: logFile,
      ...(extraEnv ?? {}),
    },
    ...rest,
  });
  runners.push(runner);
  return { runner, root, dir, logFile };
}

function pidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs: number, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`pollUntil timed out after ${timeoutMs} ms`);
}

/** Reads a pid from a file once it appears. */
async function waitForPidFile(pidFile: string, timeoutMs = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      // File not written yet; keep polling.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`pid file ${pidFile} did not appear within ${timeoutMs} ms`);
}

afterEach(async () => {
  // No child process may outlive a test, even when the test failed.
  for (const runner of runners.splice(0)) {
    if (!runner.isClosed) {
      await runner.close();
    }
  }
}, 10_000);

afterAll(() => {
  // Remove per-test temp dirs (mock logs, grandchild pid files, workspace roots).
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type AgyAcpRunnerOptionsCtor = ConstructorParameters<typeof AgyAcpRunner>[0];

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

describe("AgyAcpRunner session lifecycle", () => {
  test("startSession initializes, creates a session, and logs the wire traffic", async () => {
    const { runner, root, logFile } = makeTestScope();
    const result = await runner.startSession({ cwd: root, systemPromptAppend: "Be concise." });

    expect(result.loadSessionSupported).toBe(true);
    expect(result.systemPromptAppendSupported).toBe(true);
    expect(result.sessionId.startsWith("sess-mock-")).toBe(true);

    const lines = readLogLines(logFile);
    const init = lines.find((line) => line.method === "initialize");
    expect(init).toBeDefined();
    expect(init!.params.protocolVersion).toBe(1);
    expect(init!.params.clientInfo.name).toBe("herald");

    const sessionNews = lines.filter((line) => line.method === "session/new");
    expect(sessionNews).toHaveLength(1);
    expect(sessionNews[0].params.cwd).toBe(root);
    expect(sessionNews[0].params._meta.antigravity.systemPrompt.append).toBe("Be concise.");

    // A session created WITHOUT systemPromptAppend must not carry _meta.
    const second = await runner.startSession({ cwd: root });
    expect(second.sessionId.startsWith("sess-mock-")).toBe(true);
    const news = readLogLines(logFile).filter((line) => line.method === "session/new");
    expect(news).toHaveLength(2);
    expect(news[1].params._meta).toBeUndefined();
  }, 20_000);

  test("loadSession resumes an existing session and rejects unknown ids with -32002", async () => {
    const { runner, root } = makeTestScope();
    const created = await runner.startSession({ cwd: root });
    const loaded = await runner.loadSession(created.sessionId, root);
    expect(loaded.sessionId).toBe(created.sessionId);
    expect(loaded.loadSessionSupported).toBe(true);

    let caught: unknown;
    try {
      await runner.loadSession("sess-unknown", root);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32002);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// MCP server wire plumbing
// ---------------------------------------------------------------------------

describe("AgyAcpRunner mcpServers capability gating", () => {
  test("defaults mcpServers to [] on both session/new and session/load when omitted", async () => {
    const { runner, root, logFile } = makeTestScope();
    const created = await runner.startSession({ cwd: root });
    await runner.loadSession(created.sessionId, root);

    const lines = readLogLines(logFile);
    const sessionNew = lines.find((line) => line.method === "session/new");
    const sessionLoad = lines.find((line) => line.method === "session/load");
    expect(sessionNew?.params.mcpServers).toEqual([]);
    expect(sessionLoad?.params.mcpServers).toEqual([]);
  }, 20_000);

  test("passes stdio and http servers on session/new and strips sse with a redacted warning", async () => {
    const warnings: string[] = [];
    const headerSecret = "super-secret-sse-header-token";
    const urlSecret = "super-secret-sse-url-token";
    const stdioSecret = "super-secret-stdio-env-token";
    const sseUrl = `https://sse.example.com/events?token=${urlSecret}`;
    const { runner, root, logFile } = makeTestScope({
      secretValues: [headerSecret, urlSecret, stdioSecret],
      onWarning: (msg: string) => warnings.push(msg),
    });

    const stdioServer: acp.McpServer = {
      name: "local-fs",
      command: "node",
      args: ["server.js"],
      env: [{ name: "API_TOKEN", value: stdioSecret }],
    };
    const httpServer: acp.McpServer = {
      type: "http",
      name: "remote-http",
      url: "https://http.example.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer http-token" }],
    };
    const sseServer: acp.McpServer = {
      type: "sse",
      name: "legacy-sse",
      url: sseUrl,
      headers: [{ name: "Authorization", value: `Bearer ${headerSecret}` }],
    };

    await runner.startSession({
      cwd: root,
      mcpServers: [stdioServer, httpServer, sseServer],
    });

    const sessionNew = readLogLines(logFile).find((line) => line.method === "session/new");
    expect(sessionNew?.params.mcpServers).toEqual([stdioServer, httpServer]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("legacy-sse");
    expect(warnings[0]).toContain("sse");
    expect(warnings[0]).not.toContain(headerSecret);
    expect(warnings[0]).not.toContain(urlSecret);
    expect(warnings[0]).not.toContain(stdioSecret);
    expect(warnings[0]).not.toContain(sseUrl);
    expect(warnings[0]).not.toContain("Authorization");
  }, 20_000);

  test("passes stdio and http servers on session/load and strips sse with a redacted warning", async () => {
    const warnings: string[] = [];
    const headerSecret = "load-secret-sse-header-token";
    const urlSecret = "load-secret-sse-url-token";
    const sseUrl = `https://sse.example.com/stream?key=${urlSecret}`;
    const { runner, root, logFile } = makeTestScope({
      secretValues: [headerSecret, urlSecret],
      onWarning: (msg: string) => warnings.push(msg),
    });

    const created = await runner.startSession({ cwd: root });
    expect(warnings).toHaveLength(0);

    const stdioServer: acp.McpServer = {
      name: "local-tools",
      command: "npx",
      args: ["-y", "example-mcp"],
      env: [],
    };
    const httpServer: acp.McpServer = {
      type: "http",
      name: "docs-http",
      url: "https://docs.example.com/mcp",
      headers: [],
    };
    const sseServer: acp.McpServer = {
      type: "sse",
      name: "events-sse",
      url: sseUrl,
      headers: [{ name: "X-Api-Key", value: headerSecret }],
    };

    await runner.loadSession(created.sessionId, root, {
      mcpServers: [stdioServer, httpServer, sseServer],
    });

    const sessionLoad = readLogLines(logFile).find((line) => line.method === "session/load");
    expect(sessionLoad?.params.mcpServers).toEqual([stdioServer, httpServer]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("events-sse");
    expect(warnings[0]).toContain("sse");
    expect(warnings[0]).not.toContain(headerSecret);
    expect(warnings[0]).not.toContain(urlSecret);
    expect(warnings[0]).not.toContain(sseUrl);
    expect(warnings[0]).not.toContain("X-Api-Key");
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Prompt turns
// ---------------------------------------------------------------------------

describe("AgyAcpRunner sendPrompt", () => {
  test("streams ordered text deltas, tool call, usage, and completion", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    const result = await runner.sendPrompt(session.sessionId, "hello", {
      onEvent: (event) => events.push(event),
    });

    expect(result.sessionId).toBe(session.sessionId);
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe("Hello, world");
    expect(result.cancelled).toBe(false);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });

    const thoughtEvents = events.filter((event): event is Extract<AcpTurnEvent, { type: "thought" }> => event.type === "thought");
    expect(thoughtEvents.length).toBeGreaterThanOrEqual(1);
    expect(thoughtEvents.every((event) => event.sessionId === session.sessionId)).toBe(true);

    const textDeltas = events.filter((event): event is Extract<AcpTurnEvent, { type: "text_delta" }> => event.type === "text_delta");
    expect(textDeltas.map((event) => event.text)).toEqual(["Hello", ", ", "world"]);
    expect(textDeltas.every((event) => event.sessionId === session.sessionId)).toBe(true);

    const toolCall = events.find((event): event is Extract<AcpTurnEvent, { type: "tool_call" }> => event.type === "tool_call");
    expect(toolCall).toBeDefined();
    expect(toolCall!.toolCall.name).toBe("read_file");
    expect(toolCall!.update).toBe("tool_call");
    expect(toolCall!.toolCall.paths).toEqual([join(root, "README.md")]);

    // The real agent emits a `used: 0` usage_update when the prompt starts and
    // the real one last; consumers must read the LAST usage_update.
    const usageUpdates = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "usage" }> => event.type === "usage" && event.source === "usage_update",
    );
    expect(usageUpdates.length).toBeGreaterThanOrEqual(2);
    expect(usageUpdates[0]!.used).toBe(0);
    const usageUpdate = usageUpdates.at(-1)!;
    expect(usageUpdate.used).toBe(1234);
    expect(usageUpdate.size).toBe(1048576);
    expect(usageUpdate.turnUsage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });

    const usageResponse = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "usage" }> => event.type === "usage" && event.source === "prompt_response",
    );
    expect(usageResponse).toBeDefined();
    expect(usageResponse!.turnUsage).toEqual({ inputTokens: 10, outputTokens: 5 });

    const completed = events.find((event): event is Extract<AcpTurnEvent, { type: "completed" }> => event.type === "completed");
    expect(completed).toBeDefined();
    expect(completed!.stopReason).toBe("end_turn");
    expect(completed!.text).toBe("Hello, world");
    expect(completed!.cancelled).toBe(false);
    expect(events[events.length - 1]!.type).toBe("completed");
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Permission flows
// ---------------------------------------------------------------------------

describe("AgyAcpRunner permission handling", () => {
  test("auto-allows a safe command without consulting the permission handler", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let handlerCalled = 0;
    const result = await runner.sendPrompt(session.sessionId, "[permission:npm test]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => {
        handlerCalled += 1;
        return "deny";
      },
    });

    expect(handlerCalled).toBe(0);
    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    expect(permissionEvent!.decision).toBe("allow");
    expect(permissionEvent!.autoResolved).toBe("allow");
    expect(permissionEvent!.resolve).toBeUndefined();
    expect(result.text).toContain("permission=allow");
  }, 20_000);

  test("auto-denies a command matching a deny pattern", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let handlerCalled = 0;
    const result = await runner.sendPrompt(session.sessionId, "[permission:git commit --no-verify]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => {
        handlerCalled += 1;
        return "allow";
      },
    });

    expect(handlerCalled).toBe(0);
    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent!.decision).toBe("deny");
    expect(permissionEvent!.autoResolved).toBe("deny");
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("asks the permission handler and forwards its approval", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    const requests: AcpPermissionRequest[] = [];
    const result = await runner.sendPrompt(session.sessionId, "[permission:git push origin main]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "allow";
      },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.kind).toBe("tool");
    expect(requests[0]!.reason).toContain("approval");
    expect(requests[0]!.preview).toContain("git push origin main");
    expect(requests[0]!.supervisorEligible).toBe(false);
    // Real agent offers exactly {allow: allow_once, deny: reject_once}.
    expect(requests[0]!.options.map((option) => option.optionId)).toEqual(["allow", "deny"]);

    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent!.decision).toBe("ask");
    expect(permissionEvent!.autoResolved).toBeUndefined();
    expect(typeof permissionEvent!.resolve).toBe("function");
    expect(result.text).toContain("permission=allow");
  }, 20_000);

  test("sets supervisorEligible on AcpPermissionRequest in auto mode", async () => {
    const { runner, root } = makeTestScope({
      guardrails: { ...baseGuardrails, mode: "auto" },
    });
    const session = await runner.startSession({ cwd: root });
    const requests: AcpPermissionRequest[] = [];

    await runner.sendPrompt(session.sessionId, "[permission:cat /etc/hosts]", {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });
    await runner.sendPrompt(session.sessionId, "[permission:npm publish]", {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.supervisorEligible).toBe(true);
    expect(requests[1]!.supervisorEligible).toBe(false);
  }, 20_000);

  test("auto mode forwards projectPaths, updateProjectPaths, and hubHomeDir into permission checks", async () => {
    // Use a non-tmp sibling path so removing it from projectPaths is not still inside os.tmpdir() scratch.
    const siblingDir = "/opt/herald-test-sibling-project";
    const hubHome = mkdtempSync(join(tmpdir(), "herald-runner-hubhome-"));
    tempDirs.push(hubHome);

    const { runner, root } = makeTestScope({
      guardrails: { ...baseGuardrails, mode: "auto" },
      projectPaths: [siblingDir],
      hubHomeDir: hubHome,
    });
    const session = await runner.startSession({ cwd: root });
    const requests: AcpPermissionRequest[] = [];

    // Command inside registered sibling project is fast-path allowed (no permission request callback).
    const siblingRes = await runner.sendPrompt(session.sessionId, `[permission:cat ${siblingDir}/README.md]`, {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });
    expect(siblingRes.text).toContain("permission=allow");
    expect(requests).toHaveLength(0);

    // Editing Herald's own config.json triggers hard-floor ask with supervisorEligible: false.
    await runner.sendPrompt(session.sessionId, `[permission:sed -i '' 's/a/b/' ${hubHome}/config.json]`, {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.supervisorEligible).toBe(false);

    // Removing the sibling from projectPaths via updateProjectPaths routes it back to supervisor.
    runner.updateProjectPaths([]);
    await runner.sendPrompt(session.sessionId, `[permission:cat ${siblingDir}/README.md]`, {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.supervisorEligible).toBe(true);
  }, 20_000);

  test("resolves through event.resolve once; later resolve calls return false", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let firstResolve = false;
    let secondResolve = true;
    let resolveCalled = false;
    const result = await runner.sendPrompt(session.sessionId, "[permission:git push origin master]", {
      onEvent: (event) => {
        events.push(event);
        if (event.type === "permission_request" && event.resolve && !resolveCalled) {
          resolveCalled = true;
          firstResolve = event.resolve("deny");
          secondResolve = event.resolve("allow");
        }
      },
      // A handler that never settles: only event.resolve may finish the turn.
      onPermissionRequest: () => new Promise<"allow" | "deny">(() => {}),
    });

    expect(firstResolve).toBe(true);
    expect(secondResolve).toBe(false);
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("denies by default when the permission handler times out", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let handlerCalled = 0;
    const result = await runner.sendPrompt(session.sessionId, "[permission:git push origin main]", {
      permissionTimeoutMs: 150,
      onPermissionRequest: () => {
        handlerCalled += 1;
        return new Promise<"allow" | "deny">(() => {});
      },
    });

    expect(handlerCalled).toBe(1);
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("denies by default when no permission handler is registered", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    const result = await runner.sendPrompt(session.sessionId, "[permission:git push origin main]", {
      onEvent: (event) => events.push(event),
    });

    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent!.decision).toBe("ask");
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("routes interaction_* tool calls as questions to the handler", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const requests: AcpPermissionRequest[] = [];
    const result = await runner.sendPrompt(session.sessionId, "[interaction]", {
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "deny";
      },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.kind).toBe("question");
    expect(result.text).toContain("interaction=ans-no");
  }, 20_000);

  test("redacts secret values from permission previews", async () => {
    const { runner, root } = makeTestScope({ secretValues: ["s3cr3t-token"] });
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    await runner.sendPrompt(
      session.sessionId,
      '[permission:curl -H "Authorization: Bearer s3cr3t-token" https://example.com]',
      {
        onEvent: (event) => events.push(event),
        onPermissionRequest: async (): Promise<"allow" | "deny"> => "deny",
      },
    );

    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    expect(permissionEvent!.preview).toContain("[REDACTED]");
    expect(permissionEvent!.preview).not.toContain("s3cr3t-token");
  }, 20_000);

  test("redacts secrets from the permission title and the policy reason, not only the preview", async () => {
    const { runner, root } = makeTestScope({ secretValues: ["s3cr3t-token"] });
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let seenTitle = "";
    let seenReason = "";
    await runner.sendPrompt(session.sessionId, "[permission:cat /outside/s3cr3t-token/file]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        seenTitle = request.title;
        seenReason = request.reason;
        return "deny";
      },
    });
    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    for (const text of [permissionEvent!.title, permissionEvent!.reason, permissionEvent!.preview, seenTitle, seenReason]) {
      expect(text).not.toContain("s3cr3t-token");
    }
    expect(permissionEvent!.reason).toContain("[REDACTED]");
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Errors, quota, cancellation
// ---------------------------------------------------------------------------

describe("AgyAcpRunner errors and cancellation", () => {
  test("maps a -32003 JSON-RPC error to AcpQuotaError and emits an error event", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, "[quota-error]", { onEvent: (event) => events.push(event) });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpQuotaError);
    expect((caught as AcpQuotaError).isQuotaError).toBe(true);
    expect((caught as AcpQuotaError).code).toBe(-32003);
    const errorEvent = events.find((event): event is Extract<AcpTurnEvent, { type: "error" }> => event.type === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.isQuotaError).toBe(true);
  }, 20_000);

  test("recognizes HTTP 429 errors (-32000) as quota errors", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, "[quota-http]");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpQuotaError);
    expect((caught as AcpQuotaError).isQuotaError).toBe(true);
  }, 20_000);

  test("detects quota exhaustion reported as normal end_turn text", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, "[quota-text]");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpQuotaError);
  }, 20_000);

  test("maps generic JSON-RPC errors to AcpTurnError", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, "[error]");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpTurnError);
    expect(caught).not.toBeInstanceOf(AcpQuotaError);
    expect((caught as AcpTurnError).isQuotaError).toBe(false);
    expect((caught as AcpTurnError).code).toBe(-32603);
    expect((caught as AcpTurnError).message).toContain("boom");
  }, 20_000);

  test("aborting the signal cancels the session and completes cooperatively", async () => {
    const { runner, root, logFile } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const controller = new AbortController();
    const resultPromise = runner.sendPrompt(session.sessionId, "[slow]", { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const result = await resultPromise;

    expect(result.stopReason).toBe("cancelled");
    expect(result.cancelled).toBe(true);
    const lines = readLogLines(logFile);
    expect(lines.some((line) => line.method === "session/cancel")).toBe(true);
  }, 20_000);

  test("an already-aborted signal still cancels the session cooperatively", async () => {
    const { runner, root, logFile } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const controller = new AbortController();
    controller.abort();
    const result = await runner.sendPrompt(session.sessionId, "[slow]", { signal: controller.signal });

    expect(result.stopReason).toBe("cancelled");
    expect(result.cancelled).toBe(true);
    const lines = readLogLines(logFile);
    expect(lines.some((line) => line.method === "session/cancel")).toBe(true);
  }, 20_000);

  test("explicit cancel(sessionId) ends a hanging prompt", async () => {
    const { runner, root, logFile } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const resultPromise = runner.sendPrompt(session.sessionId, "[hang]");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await runner.cancel(session.sessionId);
    const result = await resultPromise;

    expect(result.stopReason).toBe("cancelled");
    expect(result.cancelled).toBe(true);
    const lines = readLogLines(logFile);
    expect(lines.some((line) => line.method === "session/cancel")).toBe(true);
  }, 20_000);

  test("a crashing agent process rejects the turn and closes the runner", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, "[crash]");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).message).toContain("exited");
    expect((caught as AcpError).message).toContain("code 3");
    expect((caught as AcpError).code).toBe(3);
    expect(runner.stderrTail).toContain("crashing on purpose");
    expect(runner.isClosed).toBe(true);
  }, 20_000);

  test("close() kills the whole process group and the runner rejects further use", async () => {
    const dir = makeTempDir();
    const root = makeTempDir();
    const pidFile = join(dir, "grandchild.pid");
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", join(import.meta.dir, "fixtures", "mock-acp-server.ts")],
      guardrails: baseGuardrails,
      workspaceRoot: root,
      secretValues: [],
      env: { ...buildSafeAcpEnv(), MOCK_ACP_GRANDCHILD_PID_FILE: pidFile },
    });
    runners.push(runner);

    await runner.startSession({ cwd: root });
    const runnerPid = runner.pid!;
    expect(runnerPid).toBeGreaterThan(0);
    const grandchildPid = await waitForPidFile(pidFile);

    await runner.close();
    await pollUntil(() => pidDead(runnerPid), 2000);
    await pollUntil(() => pidDead(grandchildPid), 2000);

    // Idempotent close.
    await runner.close();

    let caught: unknown;
    try {
      await runner.startSession({ cwd: root });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as Error).message).toContain("Runner is closed");
  }, 20_000);

  test("close() escalates to SIGKILL for a child that ignores SIGTERM", async () => {
    const { runner, root } = makeTestScope({
      killGraceMs: 200,
      env: { MOCK_ACP_IGNORE_SIGTERM: "1" },
    });
    await runner.startSession({ cwd: root });
    const pid = runner.pid!;
    expect(pid).toBeGreaterThan(0);

    const started = Date.now();
    await runner.close();
    const elapsed = Date.now() - started;

    // SIGTERM was ignored; SIGKILL must have landed within the grace + escalation.
    await pollUntil(() => pidDead(pid), 2_000);
    expect(elapsed).toBeLessThan(5_000);
    expect(runner.stderrTail).toContain("ignoring SIGTERM");
  }, 20_000);

  test("a dead transport with the child still alive fails the turn, closes the runner and kills the child", async () => {
    const { runner, root } = makeTestScope({ connectionCloseGraceMs: 50, killGraceMs: 200 });
    const session = await runner.startSession({ cwd: root });
    const pid = runner.pid!;
    expect(pid).toBeGreaterThan(0);

    // The SDK resolves `conn.closed` when its receive loop ends while the child
    // is alive (e.g. a stream error). Drive the runner's handler directly: a
    // 33 MiB mock line could not reproduce the teardown reliably in Bun.
    const internals = runner as unknown as { handleConnectionClosed(err: unknown): void };
    let caught: unknown;
    const prompt = runner.sendPrompt(session.sessionId, "[slow]").catch((err: unknown) => {
      caught = err;
      return null;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    internals.handleConnectionClosed(new Error("stream torn down"));

    await prompt;
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).message).toContain("ACP connection closed before the agent exited");
    expect((caught as AcpError).message).toContain("stream torn down");
    expect(runner.isClosed).toBe(true);
    // The hung child must not outlive the runner.
    await pollUntil(() => pidDead(pid), 3_000);
    expect(pidDead(pid)).toBe(true);
    // A dead runner fails fast instead of reusing the broken connection.
    await expect(runner.startSession({ cwd: root })).rejects.toThrow(/closed/i);
  }, 20_000);

  test("malformed JSON lines from the agent are skipped and do not break later turns", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    // [garbage] makes the mock print a non-JSON line before the normal answer.
    const result = await runner.sendPrompt(session.sessionId, "[garbage] hello");
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toContain("Hello");
    expect(runner.isClosed).toBe(false);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Live-verified wire shapes (agy acp --stdio 1.5.30, see scripts/verify-live-acp.ts)
// ---------------------------------------------------------------------------

describe("live-verified agy 1.5.30 wire shapes", () => {
  test("modelToSessionConfigChanges splits hub model ids into model + thought_level", () => {
    expect(modelToSessionConfigChanges("gemini-4-hydrogen-low")).toEqual([
      { configId: "model", value: "gemini-4-hydrogen" },
      { configId: "thought_level", value: "low" },
    ]);
    expect(modelToSessionConfigChanges("gemini-4-hydrogen-xhigh")).toEqual([
      { configId: "model", value: "gemini-4-hydrogen" },
      { configId: "thought_level", value: "xhigh" },
    ]);
    // No known suffix: only the model changes, thought level untouched.
    expect(modelToSessionConfigChanges("claude-opus-5-5")).toEqual([{ configId: "model", value: "claude-opus-5-5" }]);
    expect(modelToSessionConfigChanges(" gemini-4-carbon-medium ")).toEqual([
      { configId: "model", value: "gemini-4-carbon" },
      { configId: "thought_level", value: "medium" },
    ]);
  });

  test("startSession applies the model through session/set_config_option, never _meta.antigravity.model", async () => {
    const { runner, root, logFile } = makeTestScope();
    const result = await runner.startSession({ cwd: root, model: "gemini-4-hydrogen-low" });

    const lines = readLogLines(logFile);
    const sessionNew = lines.find((line) => line.method === "session/new")!;
    expect(sessionNew.params._meta).toBeUndefined();

    const sets = lines.filter((line) => line.method === "session/set_config_option");
    expect(sets.map((line) => [line.params.configId, line.params.value])).toEqual([
      ["model", "gemini-4-hydrogen"],
      ["thought_level", "low"],
    ]);
    expect(sets.every((line) => line.params.sessionId === result.sessionId)).toBe(true);

    // Result carries the post-change configOptions plus the agent's models block.
    const options = result.configOptions as Array<{ id: string; currentValue: string }>;
    expect(options.find((option) => option.id === "model")!.currentValue).toBe("gemini-4-hydrogen");
    expect(options.find((option) => option.id === "thought_level")!.currentValue).toBe("low");
    const models = result.models as { availableModels: Array<{ modelId: string }>; currentModelId: string };
    expect(models.availableModels.map((entry) => entry.modelId)).toContain("gemini-4-hydrogen-low");
    expect(typeof models.currentModelId).toBe("string");
    expect((result.modes as { currentModeId: string }).currentModeId).toBe("default");
    expect((result.meta as { antigravity: { tier: { id: string } } }).antigravity.tier.id).toBe("g1-pro-tier");
  }, 20_000);

  test("no model configured means no session/set_config_option on the wire", async () => {
    const { runner, root, logFile } = makeTestScope();
    await runner.startSession({ cwd: root });
    const lines = readLogLines(logFile);
    expect(lines.some((line) => line.method === "session/set_config_option")).toBe(false);
    expect(lines.some((line) => line.method === "session/new")).toBe(true);
  }, 20_000);

  test("runner-level model is the default and a session-level model overrides it", async () => {
    const { runner, root, logFile } = makeTestScope({ model: "gemini-4-carbon-medium" });
    const first = await runner.startSession({ cwd: root });
    const second = await runner.startSession({ cwd: root, model: "claude-opus-5-5" });

    const sets = readLogLines(logFile).filter((line) => line.method === "session/set_config_option");
    const forSession = (id: string) =>
      sets.filter((line) => line.params.sessionId === id).map((line) => [line.params.configId, line.params.value]);
    expect(forSession(first.sessionId)).toEqual([
      ["model", "gemini-4-carbon"],
      ["thought_level", "medium"],
    ]);
    expect(forSession(second.sessionId)).toEqual([["model", "claude-opus-5-5"]]);
  }, 20_000);

  test("loadSession applies the model too and returns modes/meta/models/configOptions", async () => {
    const { runner, root, logFile } = makeTestScope();
    const created = await runner.startSession({ cwd: root });
    const loaded = await runner.loadSession(created.sessionId, root, { model: "gemini-4-hydrogen-high" });

    expect(loaded.sessionId).toBe(created.sessionId);
    expect((loaded.modes as { currentModeId: string }).currentModeId).toBe("default");
    expect(loaded.models).toBeDefined();
    expect(loaded.meta).toBeDefined();
    const options = loaded.configOptions as Array<{ id: string; currentValue: string }>;
    expect(options.find((option) => option.id === "thought_level")!.currentValue).toBe("high");
    expect(readLogLines(logFile).some((line) => line.method === "session/load")).toBe(true);
  }, 20_000);

  test("a model the agent rejects fails the session with -32602 instead of running on another model", async () => {
    const { runner, root } = makeTestScope();
    let caught: unknown;
    try {
      await runner.startSession({ cwd: root, model: "not-a-real-model" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32602);
    expect((caught as AcpError).message).toContain("Unknown model ID: not-a-real-model");
  }, 20_000);

  test("setModel updates active session via session/set_config_option and rejects unknown model IDs", async () => {
    const { runner, root, logFile } = makeTestScope();
    const created = await runner.startSession({ cwd: root });
    const applied = await runner.setModel(created.sessionId, "gemini-4-hydrogen-high");
    expect(applied).toEqual({ applied: true });
    const sets = readLogLines(logFile).filter(
      (line) => line.method === "session/set_config_option" && line.params.sessionId === created.sessionId,
    );
    expect(sets.map((line) => [line.params.configId, line.params.value])).toEqual([
      ["model", "gemini-4-hydrogen"],
      ["thought_level", "high"],
    ]);

    let caught: unknown;
    try {
      await runner.setModel(created.sessionId, "not-a-real-model");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32602);

    await expect(runner.setModel(created.sessionId, "   ")).rejects.toBeInstanceOf(AcpError);
  }, 20_000);

  test("wrapAgentError redacts secrets inside JSON-RPC error data", async () => {
    const dir = makeTempDir();
    const secret = "SECRET_ERR_DATA_XYZ_99";
    const script = join(dir, "err-data-mock.ts");
    writeFileSync(
      script,
      `
import readline from "node:readline";
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32602,
        message: "bad param ${secret}",
        data: { nested: { token: "${secret}" }, "${secret}": "val" },
      },
    });
    return;
  }
});
`,
      "utf8",
    );
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      workspaceRoot: dir,
      secretValues: [secret],
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);
    let caught: unknown;
    try {
      await runner.startSession({ cwd: dir });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    const acpErr = caught as AcpError;
    expect(acpErr.message).not.toContain(secret);
    expect(acpErr.message).toContain("[REDACTED]");
    expect(JSON.stringify(acpErr.data)).not.toContain(secret);
    expect(JSON.stringify(acpErr.data)).toContain("[REDACTED]");
  }, 20_000);

  test("session/load replays history before answering and the replay never leaks into the next turn", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    await runner.sendPrompt(session.sessionId, "hello");

    // The mock replays the stored conversation (user chunk, thoughts, text,
    // tool calls) as session/update notifications BEFORE the load response.
    await runner.loadSession(session.sessionId, root);

    const events: AcpTurnEvent[] = [];
    const result = await runner.sendPrompt(session.sessionId, "hello again", {
      onEvent: (event) => events.push(event),
    });
    // Exactly one turn's worth of text: replayed "Hello, world" did not leak.
    expect(result.text).toBe("Hello, world");
    const textDeltas = events.filter((event) => event.type === "text_delta");
    expect(textDeltas.map((event) => event.text)).toEqual(["Hello", ", ", "world"]);
    // Thought chunks are streamed by the real agent but are never answer text.
    expect(result.text).not.toContain("Thinking about the request");
    expect(events.every((event) => event.type !== "text_delta" || !event.text.includes("Thinking"))).toBe(true);
  }, 20_000);

  test("real run_command permission payload reaches the guardrails via rawInput.CommandLine", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    const requests: AcpPermissionRequest[] = [];
    const result = await runner.sendPrompt(session.sessionId, "[permission:git push origin main]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (request): Promise<"allow" | "deny"> => {
        requests.push(request);
        return "allow";
      },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.toolCallId).toMatch(/^call_/);
    expect(requests[0]!.preview).toContain('"CommandLine": "git push origin main"');
    // The real agent offers exactly two options with these ids.
    expect(requests[0]!.options).toEqual([
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
    expect(result.text).toContain("permission=allow");

    // The tool_call events the hub sees for the same command use the real shape.
    const toolCalls = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "tool_call" }> => event.type === "tool_call",
    );
    expect(toolCalls[0]!.toolCall.name).toBe("run_command");
    expect(toolCalls[0]!.toolCall.kind).toBe("execute");
    expect(toolCalls[0]!.toolCall.title).toBe("git push origin main");
    expect(toolCalls[0]!.toolCall.paths).toEqual([]);
    const statuses = toolCalls.map((event) => event.toolCall.status);
    expect(statuses[0]).toBe("in_progress");
    expect(statuses).toContain("pending");
    expect(statuses.at(-1)).toBe("completed");
  }, 20_000);

  test("a --no-verify command in the real rawInput shape is denied by the guardrail", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let handlerCalled = 0;
    const result = await runner.sendPrompt(session.sessionId, "[permission:git commit -m x --no-verify]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => {
        handlerCalled += 1;
        return "allow";
      },
    });
    expect(handlerCalled).toBe(0);
    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent!.decision).toBe("deny");
    expect(permissionEvent!.title).toBe("git commit -m x --no-verify");
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("prompting an unknown session fails with -32002 while closing it is a no-op", async () => {
    const { runner, root } = makeTestScope();
    await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt("sess-unknown", "hi");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32002);
    expect((caught as AcpError).message).toContain("Session not found");
    await expect(runner.closeSession("sess-unknown")).resolves.toBeUndefined();
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Pure error classifiers
// ---------------------------------------------------------------------------

describe("error classifiers", () => {
  test("isQuotaErrorValue recognizes quota-shaped errors only", () => {
    expect(isQuotaErrorValue(new AcpQuotaError("quota exhausted"))).toBe(true);
    expect(isQuotaErrorValue({ code: -32003 })).toBe(true);
    expect(isQuotaErrorValue({ code: 429 })).toBe(true);
    expect(isQuotaErrorValue({ message: "rate limit exceeded" })).toBe(true);
    expect(
      isQuotaErrorValue({ code: -32000, message: "HTTP 429 Too Many Requests", data: { status: 429 } }),
    ).toBe(true);
    expect(isQuotaErrorValue({ code: -32000, message: "Authentication required" })).toBe(false);
    expect(isQuotaErrorValue(new AcpError("boom"))).toBe(false);
    expect(isQuotaErrorValue(null)).toBe(false);
    expect(isQuotaErrorValue(42)).toBe(false);
  });

  test("isQuotaTurnText matches the RESOURCE_EXHAUSTED signature, not a bare 429", () => {
    expect(
      isQuotaTurnText("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)."),
    ).toBe(true);
    expect(isQuotaTurnText("HTTP 429 Too Many Requests")).toBe(false);
    expect(isQuotaTurnText("All done, 429 files processed.")).toBe(false);
    expect(isQuotaTurnText("everything is fine")).toBe(false);
  });

  test("isAuthRequiredError detects -32000 authentication errors", () => {
    expect(isAuthRequiredError(new AcpError("auth required", { code: -32000 }))).toBe(true);
    expect(isAuthRequiredError({ code: -32000 })).toBe(true);
    expect(isAuthRequiredError(new AcpError("boom", { code: -32603 }))).toBe(false);
    expect(isAuthRequiredError({ code: -32003 })).toBe(false);
    expect(isAuthRequiredError(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Image prompt blocks (chat-ops spec §3.6)
// ---------------------------------------------------------------------------

describe("AgyAcpRunner image prompt blocks", () => {
  /** Writes a file with deterministic (non-image) bytes; the mock never decodes them. */
  function writeAttachment(dir: string, name: string, bytes: number): string {
    const filePath = join(dir, name);
    writeFileSync(filePath, Buffer.alloc(bytes, 0x89));
    return filePath;
  }

  test("the size is checked by stat before any read: an unreadable 6 MB image is reported as oversized, not missing", async () => {
    const { runner, root, dir, logFile } = makeTestScope();
    const locked = join(dir, "locked.png");
    writeFileSync(locked, "");
    truncateSync(locked, MAX_IMAGE_PROMPT_BYTES + 1_000_000); // sparse: no bytes on disk
    chmodSync(locked, 0o000); // a read-first implementation would fail with EACCES and report "not found"
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, [{ type: "image", path: locked }] satisfies PromptBlock[]);
    } catch (err) {
      caught = err;
    } finally {
      chmodSync(locked, 0o600);
    }
    // Under root chmod 000 is a no-op, so there the read succeeds and the post-read
    // byte check reports the same size error; as a regular user only stat-first does.
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as Error).message).toContain(locked);
    expect((caught as Error).message).toContain("5 MB");
    expect((caught as Error).message).not.toContain("not found");
    expect(readLogLines(logFile).some((line) => line.method === "session/prompt")).toBe(false);
  });

  test("a non-regular image path (a directory) is refused before any read or request", async () => {
    const { runner, root, logFile } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, [{ type: "image", path: root }] satisfies PromptBlock[]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as Error).message).toContain("is not a regular file");
    expect(readLogLines(logFile).some((line) => line.method === "session/prompt")).toBe(false);
  });

  test("an image block is sent as base64 ImageContent with the extension's mime type", async () => {
    const { runner, root, dir, logFile } = makeTestScope();
    const png = writeAttachment(dir, "shot.png", 64);
    const session = await runner.startSession({ cwd: root });
    const result = await runner.sendPrompt(session.sessionId, [
      { type: "text", text: "What is in this file? [echo-blocks]" },
      { type: "image", path: png },
    ] satisfies PromptBlock[]);
    // The mock echo proves it received exactly one text and one image block.
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe("blocks:text,image");

    // The raw JSON-RPC log proves the wire shape: base64 data + image/png.
    const prompts = readLogLines(logFile).filter((line) => line.method === "session/prompt");
    expect(prompts).toHaveLength(1);
    const blocks = prompts[0]!.params.prompt as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "text", text: "What is in this file? [echo-blocks]" });
    expect(blocks[1]!.type).toBe("image");
    expect(blocks[1]!["mimeType"]).toBe("image/png");
    expect(blocks[1]!["data"]).toBe(readFileSync(png).toString("base64"));
  }, 20_000);

  test("an image larger than 5 MB is rejected before any session/prompt request is sent", async () => {
    const { runner, root, dir, logFile } = makeTestScope();
    const big = writeAttachment(dir, "big.png", MAX_IMAGE_PROMPT_BYTES + 1);
    const session = await runner.startSession({ cwd: root });
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, [
        { type: "text", text: "look at this" },
        { type: "image", path: big },
      ] satisfies PromptBlock[]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as Error).message).toContain(big);
    expect((caught as Error).message).toContain("5 MB");
    // The request must never have been issued.
    expect(readLogLines(logFile).some((line) => line.method === "session/prompt")).toBe(false);
    // The failed conversion left the turn map clean: the session still works.
    const after = await runner.sendPrompt(session.sessionId, "still usable");
    expect(after.text).toBe("Hello, world");
  }, 20_000);

  test("a missing image file fails with a clear error", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const missing = join(root, "does-not-exist.png");
    let caught: unknown;
    try {
      await runner.sendPrompt(session.sessionId, [
        { type: "text", text: "look" },
        { type: "image", path: missing },
      ] satisfies PromptBlock[]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as Error).message).toContain("Image attachment not found");
    expect((caught as Error).message).toContain(missing);
  }, 20_000);

  test("jpeg and webp map to their mime types", async () => {
    const { runner, root, dir, logFile } = makeTestScope();
    const jpg = writeAttachment(dir, "photo.jpg", 16);
    const webp = writeAttachment(dir, "pic.webp", 16);
    const session = await runner.startSession({ cwd: root });
    const result = await runner.sendPrompt(session.sessionId, [
      { type: "text", text: "[echo-blocks]" },
      { type: "image", path: jpg },
      { type: "image", path: webp },
    ] satisfies PromptBlock[]);
    expect(result.text).toBe("blocks:text,image,image");
    const blocks = readLogLines(logFile).find((line) => line.method === "session/prompt")!.params
      .prompt as Array<{ type: string; mimeType?: string }>;
    expect(blocks[1]!.mimeType).toBe("image/jpeg");
    expect(blocks[2]!.mimeType).toBe("image/webp");
  }, 20_000);
});

describe("C1 and I5 runner security controls", () => {
  test("permissionPolicy deny_all denies even safe commands without consulting handler", async () => {
    const { runner, root } = makeTestScope({ permissionPolicy: "deny_all" });
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    let handlerCalled = 0;
    const result = await runner.sendPrompt(session.sessionId, "[permission:npm test]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => {
        handlerCalled += 1;
        return "allow";
      },
    });

    expect(handlerCalled).toBe(0);
    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    expect(permissionEvent!.decision).toBe("deny");
    expect(permissionEvent!.autoResolved).toBe("deny");
    expect(permissionEvent!.reason).toContain("deny_all");
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("setWorkspaceRoot updates permission boundary dynamically", async () => {
    const { runner, root } = makeTestScope({ workspaceRoot: undefined });
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];
    runner.setWorkspaceRoot(root);

    const result = await runner.sendPrompt(session.sessionId, "[permission:cat /etc/hosts]", {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => "deny",
    });

    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    expect(permissionEvent!.decision).toBe("ask");
    expect(permissionEvent!.reason).toContain("outside");
    expect(result.text).toContain("permission=deny");
  }, 20_000);

  test("updateSecrets redacts newly added secrets on subsequent permission events", async () => {
    const { runner, root } = makeTestScope({ secretValues: [] });
    const session = await runner.startSession({ cwd: root });
    const rotated = "rotated-secret-value-9911";
    runner.updateSecrets([rotated]);
    const events: AcpTurnEvent[] = [];

    await runner.sendPrompt(session.sessionId, `[permission:cat /outside/${rotated}/file]`, {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async (): Promise<"allow" | "deny"> => "deny",
    });

    const permissionEvent = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "permission_request" }> => event.type === "permission_request",
    );
    expect(permissionEvent).toBeDefined();
    expect(permissionEvent!.preview).not.toContain(rotated);
    expect(permissionEvent!.preview).toContain("[REDACTED]");
    expect(permissionEvent!.title).not.toContain(rotated);
  }, 20_000);

  test("permissionPolicy read_only allows in-workspace read and denies shell without asking callback", async () => {
    const { runner, root } = makeTestScope({ permissionPolicy: "read_only" });
    const session = await runner.startSession({ cwd: root });
    let askCalled = false;
    const events: AcpTurnEvent[] = [];

    await runner.sendPrompt(session.sessionId, `[permission:cat ${join(root, "README.md")}]`, {
      onEvent: (event) => events.push(event),
      onPermissionRequest: async () => {
        askCalled = true;
        return "allow" as const;
      },
    });
    expect(askCalled).toBe(false);
    const perm = events.find(
      (e): e is Extract<AcpTurnEvent, { type: "permission_request" }> => e.type === "permission_request",
    );
    expect(perm?.decision).toBe("deny");
    expect(perm?.reason).toContain("read_only");
  }, 20_000);
});

describe("AgyAcpRunner mid-turn retry and authoritative response buffer handling", () => {
  test("resets stale partial buffer when a new messageId starts mid-turn without a tool call", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[retry-mid-turn]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Confirmed! Clean retried answer.");
    expect(result.text).not.toContain("t_partial");
    expect(result.text).not.toStartWith("\n");

    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]!.text).toBe("");

    const completed = events.find(
      (event): event is Extract<AcpTurnEvent, { type: "completed" }> => event.type === "completed",
    );
    expect(completed?.text).toBe("Confirmed! Clean retried answer.");
  }, 20_000);

  test("resets aborted partial text when a new-messageId thought chunk starts a retry before tool calls", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[retry-after-thought]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Fresh answer after thought retry");
    expect(result.text).not.toContain("Aborted partial");
    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]!.text).toBe("");
  }, 20_000);

  test("preserves pre-tool text while discarding an aborted post-tool retry attempt", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[retry-after-tool]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Checking files...\nAll checks passed.");
    expect(result.text).not.toContain("Stale");
    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]!.text).toBe("Checking files...\n");
  }, 20_000);

  test("resets buffer on explicit _meta.reset flag even when messageId is unchanged", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[retry-meta-reset]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Clean replacement");
    expect(result.text).not.toContain("Stale attempt");
    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]!.text).toBe("");
  }, 20_000);

  test("replaces stale streamed chunks with authoritative session/prompt response text without concatenating", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[response-authoritative]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Authoritative final answer");
    expect(result.text).not.toContain("Aborted partial");
    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(1);
    expect(resets[0]!.text).toBe("Authoritative final answer");
  }, 20_000);

  test("does not duplicate text or emit spurious reset when response text matches streamed chunks", async () => {
    const { runner, root } = makeTestScope();
    const session = await runner.startSession({ cwd: root });
    const events: AcpTurnEvent[] = [];

    const result = await runner.sendPrompt(session.sessionId, "[response-authoritative-identical]", {
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe("Same final text");
    const resets = events.filter(
      (event): event is Extract<AcpTurnEvent, { type: "text_reset" }> => event.type === "text_reset",
    );
    expect(resets).toHaveLength(0);
  }, 20_000);
});
