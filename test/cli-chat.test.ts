// Unit tests for the pure helpers of the terminal chat client.

import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { appConfigSchema } from "../src/config";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { startWsServer, parseAttachments, type WsServerHandle } from "../src/channels/ws-server";
import type { AgentRunner, SendPromptOptions, StartSessionOptions, StartSessionResult } from "../src/acp/runner";
import {
  parseChatInput,
  createChatRenderer,
  TRAILING_GRACE_MS,
  runCliChat,
  nextReconnectDelayMs,
  createMessageDeduper,
} from "../src/channels/cli-chat";
import type { HubEvent } from "../src/hub/orchestrator";

/** Collects renderer output into a single string. */
function capture(): { write: (text: string) => void; out: () => string } {
  let buffer = "";
  return { write: (text) => { buffer += text; }, out: () => buffer };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs = 3000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("pollUntil: condition not met in time");
}

function messageEvent(role: "user" | "assistant", content: string, source = "telegram"): HubEvent {
  return {
    type: "message",
    message: { id: 1, taskId: null, role, source, content, createdAt: 0 },
  } as unknown as HubEvent;
}

describe("parseChatInput", () => {
  test("empty and whitespace-only lines", () => {
    expect(parseChatInput("")).toEqual({ kind: "empty" });
    expect(parseChatInput("   ")).toEqual({ kind: "empty" });
  });

  test("exit aliases are case-insensitive", () => {
    expect(parseChatInput("/exit")).toEqual({ kind: "exit" });
    expect(parseChatInput("/QUIT")).toEqual({ kind: "exit" });
    expect(parseChatInput("/q")).toEqual({ kind: "exit" });
  });

  test("approve/deny with an id", () => {
    expect(parseChatInput("/approve a_abc123")).toEqual({ kind: "approval", allow: true, id: "a_abc123" });
    expect(parseChatInput("/deny a_abc123")).toEqual({ kind: "approval", allow: false, id: "a_abc123" });
    expect(parseChatInput("/a t_1")).toEqual({ kind: "approval", allow: true, id: "t_1" });
    expect(parseChatInput("/d t_1")).toEqual({ kind: "approval", allow: false, id: "t_1" });
    expect(parseChatInput("  /approve   a_1  ")).toEqual({ kind: "approval", allow: true, id: "a_1" });
  });

  test("approve/deny without an id shows usage", () => {
    expect(parseChatInput("/approve")).toEqual({ kind: "approval_usage" });
    expect(parseChatInput("/deny")).toEqual({ kind: "approval_usage" });
    expect(parseChatInput("/a")).toEqual({ kind: "approval_usage" });
    expect(parseChatInput("/d")).toEqual({ kind: "approval_usage" });
  });

  test("other slash text becomes a command", () => {
    expect(parseChatInput("/stop")).toEqual({ kind: "command", command: "/stop" });
    expect(parseChatInput("/new extra args")).toEqual({ kind: "command", command: "/new extra args" });
  });

  test("plain text becomes a message", () => {
    expect(parseChatInput("hello hub")).toEqual({ kind: "message", content: "hello hub" });
    expect(parseChatInput("  trim me  ")).toEqual({ kind: "message", content: "trim me" });
  });

  test("/attach parses a staged path and /attach alone prints usage", () => {
    expect(parseChatInput("/attach /tmp/report.pdf")).toEqual({
      kind: "attach",
      path: "/tmp/report.pdf",
    });
    // Extra whitespace around the line and between command and path is trimmed.
    expect(parseChatInput("  /attach   /tmp/shot.png  ")).toEqual({
      kind: "attach",
      path: "/tmp/shot.png",
    });
    expect(parseChatInput("/attach")).toEqual({ kind: "attach_usage" });
  });
});

describe("createChatRenderer", () => {
  test("streams deltas once and does not print the final message twice", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_text_delta", turnId: 1, text: "Hello " } as HubEvent);
    renderer.handleEvent({ type: "turn_text_delta", turnId: 1, text: "world" } as HubEvent);
    // The orchestrator emits the final text as an assistant message first.
    renderer.handleEvent(messageEvent("assistant", "Hello world"));
    renderer.handleEvent({ type: "turn_completed", turnId: 1, text: "Hello world", cancelled: false, stopReason: "end_turn" } as HubEvent);
    expect(c.out()).toBe("Hello world\n");
  });

  test("prints a changed final text once after the stream", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_text_delta", turnId: 1, text: "partial " } as HubEvent);
    renderer.handleEvent(messageEvent("assistant", "partial and corrected"));
    renderer.handleEvent({ type: "turn_completed", turnId: 1, text: "partial and corrected", cancelled: false, stopReason: "end_turn" } as HubEvent);
    expect(c.out()).toBe("partial \npartial and corrected\n");
  });

  test("prints trailing non-final entries before the final text", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent(messageEvent("assistant", "extra note"));
    renderer.handleEvent({ type: "turn_completed", turnId: 1, text: "the final", cancelled: false, stopReason: "end_turn" } as HubEvent);
    expect(c.out()).toBe("\nextra note\nthe final\n");
  });

  test("turn_error prints the trailing system message exactly once", async () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_text_delta", turnId: 1, text: "partial" } as HubEvent);
    renderer.handleEvent({ type: "turn_error", turnId: 1, message: "boom", isQuotaError: false } as HubEvent);
    // The orchestrator posts the system message right after the emit; over a
    // socket that can be a separate frame (hence a macrotask hop here).
    await sleep(5);
    renderer.handleEvent(messageEvent("assistant", "Turn failed: boom"));
    await sleep(TRAILING_GRACE_MS + 20);
    const out = c.out();
    expect(out).toBe("partialTurn failed: boom\n");
    expect(out.split("Turn failed: boom")).toHaveLength(2);
    expect(out).not.toContain("⚠️");
  });

  test("turn_error with no trailing prints the warning once", async () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_error", turnId: 1, message: "boom", isQuotaError: false } as HubEvent);
    expect(c.out()).toBe(""); // nothing printed during the grace period
    await sleep(TRAILING_GRACE_MS + 20);
    expect(c.out()).toBe("⚠️ boom\n");
    renderer.handleEvent(messageEvent("assistant", "later system note"));
    expect(c.out()).toBe("⚠️ boom\nlater system note\n");
  });

  test("a non-message event ends the turn_error grace period", async () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_error", turnId: 1, message: "boom", isQuotaError: false } as HubEvent);
    renderer.handleEvent({ type: "turn_started", turnId: 2, source: "cli" } as HubEvent);
    expect(c.out()).toBe("⚠️ boom\n");
    await sleep(TRAILING_GRACE_MS + 20);
    expect(c.out()).toBe("⚠️ boom\n"); // the cleared timer must not print again
  });

  test("approval block contains the id and both commands", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({
      type: "approval_needed",
      approval: {
        approvalId: "a_abc123",
        taskId: "t_9",
        preview: "rm -rf /",
        title: "Run shell command",
        kind: "tool",
        createdAt: 0,
      },
    } as HubEvent);
    const out = c.out();
    expect(out).toContain("🔐 APPROVAL REQUIRED  a_abc123  (task t_9)");
    expect(out).toContain("Run shell command");
    expect(out).toContain("rm -rf /");
    expect(out).toContain("→ /approve a_abc123   |   /deny a_abc123");
  });

  test("approval block shows hub turn scope for null taskId", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({
      type: "approval_needed",
      approval: { approvalId: "a_1", taskId: null, preview: "x", title: "T", kind: "tool", createdAt: 0 },
    } as HubEvent);
    expect(c.out()).toContain("(hub turn)");
  });

  test("user messages from other surfaces carry a source tag", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent(messageEvent("user", "hi from the field", "telegram"));
    expect(c.out()).toBe("[telegram] hi from the field\n");
  });

  test("a user message with files prints one 📎 line per file after the content", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({
      type: "message",
      message: { id: 5, taskId: null, role: "user", source: "cli", content: "look", createdAt: 0 },
      files: ["/tmp/a.png", "/tmp/b.pdf"],
    } as unknown as HubEvent);
    expect(c.out()).toBe("[cli] look\n📎 /tmp/a.png\n📎 /tmp/b.pdf\n");
  });

  test("assistant finals already carry their 📎 lines; turn_completed.files are not duplicated", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    const final = "done\n📎 /tmp/a.png";
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent(messageEvent("assistant", final));
    renderer.handleEvent({
      type: "turn_completed",
      turnId: 1,
      text: final,
      cancelled: false,
      stopReason: "end_turn",
      files: ["/tmp/a.png"],
    } as HubEvent);
    // The streamed buffer is empty, so the final is printed with a leading
    // newline; the files line comes from the final text itself, not from files.
    expect(c.out()).toBe("\ndone\n📎 /tmp/a.png\n");
  });

  test("turn_completed.files print only when no assistant message was rendered", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    renderer.handleEvent({ type: "turn_text_delta", turnId: 1, text: "streamed final" } as HubEvent);
    renderer.handleEvent({
      type: "turn_completed",
      turnId: 1,
      text: "streamed final",
      cancelled: false,
      stopReason: "end_turn",
      files: ["/tmp/only.png"],
    } as HubEvent);
    expect(c.out()).toBe("streamed final📎 /tmp/only.png\n\n");
  });

  test("lifecycle events render as expected", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleEvent({ type: "stopped", droppedQueued: 2 } as HubEvent);
    renderer.handleEvent({ type: "session_reset" } as HubEvent);
    renderer.handleEvent({ type: "session_reaped" } as HubEvent);
    renderer.handleEvent({ type: "usage", text: "hidden" } as HubEvent);
    expect(c.out()).toBe("⏹ stopped (dropped 2 queued)\n↺ hub session reset\n(hub ACP session reaped after idle)\n");
  });

  test("handleResult renders idle, silence, and queue depth", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleResult({ ok: false, reason: "idle" });
    expect(c.out()).toBe("nothing to stop.\n");
  });

  test("handleResult is silent for unknown_command and notes queue depth", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleResult({ ok: false, reason: "unknown_command" });
    renderer.handleResult({ ok: false, reason: "empty" });
    renderer.handleResult({ ok: true, queued: 1, messageId: 1 });
    expect(c.out()).toBe("");
    renderer.handleResult({ ok: true, queued: 3, messageId: 2 });
    expect(c.out()).toBe("(queued: 2 message(s) ahead)\n");
  });

  test("handleError renders a warning line", () => {
    const c = capture();
    const renderer = createChatRenderer(c.write);
    renderer.handleError("invalid_json");
    expect(c.out()).toBe("⚠ invalid_json\n");
  });
});

// ---------------------------------------------------------------------------
// Reconnect helpers
// ---------------------------------------------------------------------------

describe("nextReconnectDelayMs", () => {
  test("attempt 0 returns the base delay", () => {
    expect(nextReconnectDelayMs(0)).toBe(500);
    expect(nextReconnectDelayMs(0, 10)).toBe(10);
  });

  test("grows exponentially with the attempt", () => {
    expect(nextReconnectDelayMs(1)).toBe(1000);
    expect(nextReconnectDelayMs(2)).toBe(2000);
    expect(nextReconnectDelayMs(3, 100, 5000)).toBe(800);
  });

  test("caps at capMs", () => {
    expect(nextReconnectDelayMs(10)).toBe(10_000);
    expect(nextReconnectDelayMs(30, 500, 4000)).toBe(4000);
  });
});

describe("createMessageDeduper", () => {
  test("accepts unseen ids and rejects seen ones", () => {
    const isFresh = createMessageDeduper();
    expect(isFresh(1)).toBe(true);
    expect(isFresh(1)).toBe(false);
    expect(isFresh(2)).toBe(true);
    expect(isFresh(2)).toBe(false);
    expect(isFresh(3)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runCliChat: auto-reconnect with ?after=<lastMessageId> replay
// ---------------------------------------------------------------------------

describe("runCliChat reconnect", () => {
  test("reconnects after a server drop and prints each message exactly once", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "tests",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const runner: AgentRunner = {
      startSession: async (): Promise<StartSessionResult> => ({
        sessionId: "s_tiny",
        agentCapabilities: {},
        loadSessionSupported: true,
        systemPromptAppendSupported: true,
      }),
      loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
        sessionId,
        agentCapabilities: {},
        loadSessionSupported: true,
        systemPromptAppendSupported: true,
      }),
      sendPrompt: async (sessionId: string) => ({
        sessionId,
        stopReason: "end_turn",
        text: "ok",
        cancelled: false,
      }),
      cancel: async () => {},
      closeSession: async () => {},
      close: async () => {},
    };
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => runner,
      cwd: "/tmp/herald-hub-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    });
    const token = "chat-reconnect-token";
    let handle: WsServerHandle | null = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const port = handle.port;

    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const chat = runCliChat({
      port,
      token,
      input: input as unknown as NodeJS.ReadableStream,
      output,
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 10,
    });

    try {
      // First connect: prompt appears, recent history fetched (empty DB).
      await pollUntil(() => out.includes("> "), 2000);

      await orch.handleUserMessage("telegram", "msgA-9f1");
      await orch.handleUserMessage("telegram", "msgB-9f2");
      await pollUntil(() => out.includes("msgA-9f1") && out.includes("msgB-9f2"), 2000);
      await orch.idle();

      // Drop the server under the connected client.
      await handle.close();
      handle = null;

      // A message posted while the client is offline.
      await orch.handleUserMessage("telegram", "msgC-9f3");
      await orch.idle();

      // New server on the SAME port: the client must reconnect with ?after
      // and receive msgC-9f3 via replay, with no message printed twice.
      handle = await startWsServer({ port, token, orchestrator: orch, db });
      await pollUntil(() => out.includes("msgC-9f3"), 3000);

      const count = (needle: string): number => out.split(needle).length - 1;
      expect(count("msgA-9f1")).toBe(1);
      expect(count("msgB-9f2")).toBe(1);
      expect(count("msgC-9f3")).toBe(1);
      expect(out).toContain("(reconnecting in");
    } finally {
      input.end();
      await chat;
      if (handle !== null) await handle.close();
      db.close();
    }
  }, 8000);
});

// ---------------------------------------------------------------------------
// runCliChat /attach: client-side staging (spec §3.5)
// ---------------------------------------------------------------------------

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

interface ChatHarness {
  db: ReturnType<typeof openDatabase>;
  orch: HubOrchestrator;
  prompts: { sessionId: string; prompt: string }[];
  userFiles: (string[] | undefined)[];
  port: number;
  token: string;
  close(): Promise<void>;
}

/** Hub chat harness: real orchestrator + recording runner + live ws server. */
async function makeChatHarness(): Promise<ChatHarness> {
  const db = openDatabase(":memory:");
  const config = appConfigSchema.parse({
    profile: "tests",
    projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
  });
  const prompts: { sessionId: string; prompt: string }[] = [];
  const runner: AgentRunner = {
    startSession: async (_opts: StartSessionOptions): Promise<StartSessionResult> => ({
      sessionId: "s_chat",
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
      sessionId,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    sendPrompt: async (sessionId: string, prompt: string, _opts?: SendPromptOptions) => {
      prompts.push({ sessionId, prompt });
      return { sessionId, stopReason: "end_turn", text: "ok", cancelled: false };
    },
    cancel: async () => {},
    closeSession: async () => {},
    close: async () => {},
  };
  const orch = new HubOrchestrator({
    db,
    config,
    secrets: [],
    runnerFactory: () => runner,
    cwd: "/tmp/herald-chat-tests",
    timeouts: { acpIdleTimeoutMs: 60_000, approvalTimeoutMs: 200 },
  });
  const userFiles: (string[] | undefined)[] = [];
  orch.subscribe((event) => {
    if (event.type === "message" && event.message.role === "user") userFiles.push(event.files);
  });
  const token = "chat-attach-token";
  const handle = await startWsServer({ port: 0, token, orchestrator: orch, db });
  return {
    db,
    orch,
    prompts,
    userFiles,
    port: handle.port,
    token,
    close: async () => {
      await handle.close();
      db.close();
    },
  };
}

let attachTempDirs: string[] = [];

afterEach(() => {
  for (const dir of attachTempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runCliChat /attach", () => {
  test("stages files, accumulates several and sends them with the next message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-chat-attach-"));
    attachTempDirs.push(dir);
    const png = join(dir, "shot.png");
    const pdf = join(dir, "doc.pdf");
    writeFileSync(png, PNG_BYTES);
    writeFileSync(pdf, PDF_BYTES);

    const h = await makeChatHarness();
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const chat = runCliChat({
      port: h.port,
      token: h.token,
      input: input as unknown as NodeJS.ReadableStream,
      output,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => out.includes("> "), 2000);

      // A missing file is reported and stages nothing.
      input.write("/attach /nonexistent/shot.png\n");
      await pollUntil(() => out.includes("⚠️"), 2000);
      expect(out).toContain("not found");

      // Two staged files accumulate.
      input.write(`/attach ${png}\n`);
      await pollUntil(() => out.includes("📎 staged"), 2000);
      input.write(`/attach ${pdf}\n`);
      await pollUntil(() => out.split("📎 staged").length - 1 === 2, 2000);
      expect(out).toContain("— it will be sent with your next message");

      // The empty line sends the staged attachments with empty content.
      input.write("\n");
      await pollUntil(() => h.prompts.length > 0, 3000);
      await h.orch.idle();

      expect(h.prompts).toHaveLength(1);
      expect(h.userFiles[0]).toEqual([png, pdf]);

      // The staged list is cleared: another empty line sends nothing.
      input.write("\n");
      await sleep(80);
      expect(h.prompts).toHaveLength(1);
    } finally {
      input.end();
      await chat;
      await h.close();
    }
  }, 8000);

  test("/attach followed by /exit keeps files staged and sends nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-chat-attach-exit-"));
    attachTempDirs.push(dir);
    const png = join(dir, "shot.png");
    writeFileSync(png, PNG_BYTES);

    const h = await makeChatHarness();
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const chat = runCliChat({
      port: h.port,
      token: h.token,
      input: input as unknown as NodeJS.ReadableStream,
      output,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => out.includes("> "), 2000);
      input.write(`/attach ${png}\n`);
      await pollUntil(() => out.includes("📎 staged"), 2000);
      input.write("/exit\n");
      await chat;
      await sleep(50);
      expect(h.prompts).toHaveLength(0);
    } finally {
      input.end();
      await h.close();
    }
  }, 8000);
});

// ---------------------------------------------------------------------------
// ws-server parseAttachments (spec §3.5)
// ---------------------------------------------------------------------------

describe("parseAttachments", () => {
  test("accepts a valid list and returns Attachment objects", () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-parse-att-"));
    attachTempDirs.push(dir);
    const png = join(dir, "shot.png");
    writeFileSync(png, PNG_BYTES);

    const parsed = parseAttachments([
      { path: png, kind: "image", mimeType: "image/png", bytes: PNG_BYTES.length, name: "shot.png" },
    ]);
    expect(parsed).toEqual([
      { path: png, kind: "image", mimeType: "image/png", bytes: PNG_BYTES.length, name: "shot.png" },
    ]);
    expect(parseAttachments([])).toEqual([]);
  });

  test("rejects non-arrays, relative paths and missing files", () => {
    expect(parseAttachments("nope")).toBeNull();
    expect(parseAttachments(null)).toBeNull();
    expect(parseAttachments({ path: "/tmp/a.png" })).toBeNull();
    expect(
      parseAttachments([{ path: "relative/a.png", kind: "image", mimeType: "image/png", bytes: 1, name: "a" }]),
    ).toBeNull();
    expect(
      parseAttachments([{ path: "/nonexistent/a.png", kind: "image", mimeType: "image/png", bytes: 1, name: "a" }]),
    ).toBeNull();
    expect(
      parseAttachments([{ path: "/tmp/a.png", kind: "video", mimeType: "image/png", bytes: 1, name: "a" }]),
    ).toBeNull();
    expect(
      parseAttachments([{ path: "/tmp/a.png", kind: "image", mimeType: "image/png", bytes: -1, name: "a" }]),
    ).toBeNull();
  });

  test("POST /api/messages accepts attachments and rejects invalid ones with 400", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-ws-post-"));
    attachTempDirs.push(dir);
    const png = join(dir, "shot.png");
    writeFileSync(png, PNG_BYTES);

    const h = await makeChatHarness();
    const headers = { authorization: `Bearer ${h.token}`, "content-type": "application/json" };
    try {
      const ok = await fetch(`http://127.0.0.1:${h.port}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: "see the shot",
          attachments: [
            { path: png, kind: "image", mimeType: "image/png", bytes: PNG_BYTES.length, name: "shot.png" },
          ],
        }),
      });
      expect(ok.status).toBe(202);
      await h.orch.idle();
      expect(h.userFiles[0]).toEqual([png]);

      const bad = await fetch(`http://127.0.0.1:${h.port}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: "x",
          attachments: [{ path: "relative.png", kind: "image", mimeType: "image/png", bytes: 1, name: "r" }],
        }),
      });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error?: string }).error).toBe("invalid_attachments");
    } finally {
      await h.close();
    }
  }, 8000);
});
