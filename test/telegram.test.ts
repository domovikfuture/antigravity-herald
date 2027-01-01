// Offline tests for the Telegram channel: a mocked grammy API transport
// records every call; no network access happens anywhere in this file.

import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { openDatabase } from "../src/db";
import { appConfigSchema, type AppConfig, type TelegramLanguage, type TelegramVerbosity } from "../src/config";
import {
  AcpTurnError,
  type AcpPermissionRequest,
  type AcpTurnResult,
  type AgentRunner,
  type SendPromptOptions,
  type StartSessionOptions,
  type StartSessionResult,
} from "../src/acp/runner";
import { createTask, blockTask, getApprovalRecord, getTask, listTaskEvents } from "../src/kanban/state";
import { HubOrchestrator, type HubDeps, type HubEvent } from "../src/hub/orchestrator";
import {
  TelegramChannel,
  dedupeApprovalPreview,
  splitMessage,
  truncateHtml,
  BLOCKED_QUESTION_EVENT,
} from "../src/channels/telegram";
import {
  TELEGRAM_I18N,
  TELEGRAM_LANGUAGES,
  formatTemplate,
  getTelegramStrings,
} from "../src/channels/telegram-i18n";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SECRET = "super-secret-hub-token-9f2";
const TOKEN = "123456:TEST-TOKEN-xyz";
const BOT_USERNAME = "herald_test_bot";
const BOT_INFO = {
  id: 42,
  is_bot: true as const,
  first_name: "Test",
  username: BOT_USERNAME,
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};
const OWNER_ID = 101;
const CHAT_ID = 777000;
const HUB_CWD = "/tmp/herald-telegram-tests";

function makeConfig(): AppConfig {
  return appConfigSchema.parse({
    profile: "tests",
    projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(intervalMs);
  }
  throw new Error("pollUntil: condition not met in time");
}

// ---------------------------------------------------------------------------
// Scripted in-memory FakeRunner (offline AgentRunner)
// ---------------------------------------------------------------------------

interface TurnScript {
  text?: string;
  deltas?: string[];
  /** Delay between deltas so the edit throttle has time to fire. */
  deltaDelayMs?: number;
  /** Optional hook run after deltas and before the turn returns/throws. */
  beforeComplete?: (emitDelta: (text: string) => void) => Promise<void>;
  permission?: { title: string; preview: string; kind?: "tool" | "question" };
  throw?: Error;
}

function startResult(sessionId: string): StartSessionResult {
  return { sessionId, agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: true };
}

class FakeRunner implements AgentRunner {
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly decisions: ("allow" | "deny")[] = [];
  private callIndex = 0;
  private sessionCount = 0;

  constructor(private readonly scripts: TurnScript[]) {}

  async startSession(_opts: StartSessionOptions): Promise<StartSessionResult> {
    return startResult(`s_${this.sessionCount++}`);
  }

  async loadSession(sessionId: string): Promise<StartSessionResult> {
    return startResult(sessionId);
  }

  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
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
        reason: "requires approval",
        signal: new AbortController().signal,
      };
      this.decisions.push(await handler(request));
    }
    if (script.deltas !== undefined) {
      for (const delta of script.deltas) {
        if (script.deltaDelayMs !== undefined) await sleep(script.deltaDelayMs);
        opts?.onEvent?.({ type: "text_delta", sessionId, text: delta });
      }
    }
    if (script.beforeComplete !== undefined) {
      await script.beforeComplete((text) => {
        opts?.onEvent?.({ type: "text_delta", sessionId, text });
      });
    }
    if (script.throw !== undefined) throw script.throw;
    return { sessionId, stopReason: "end_turn", text: script.text ?? "ok", cancelled: false };
  }

  async cancel(_sessionId: string): Promise<void> {}
  async closeSession(_sessionId: string): Promise<void> {}
  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Mock Telegram API transport
// ---------------------------------------------------------------------------

interface RecordedCall {
  method: string;
  payload: Record<string, unknown>;
}

interface SentMessage {
  messageId: number;
  chatId: number;
  text: string;
}

/** One scripted transport failure; null falls through to the normal handler. */
type ScriptedFailure = {
  ok: false;
  error_code: number;
  description: string;
  parameters?: { retry_after?: number };
};

class TelegramMock {
  readonly calls: RecordedCall[] = [];
  readonly sent: SentMessage[] = [];
  private nextMessageId = 1000;
  private readonly liveText = new Map<number, string>();
  private readonly scripts = new Map<string, (ScriptedFailure | null)[]>();
  private readonly gates = new Map<string, Array<{ promise: Promise<void>; onStart: () => void }>>();

  /** Scripts the next outcomes for `method`; `null` entries use the normal handler. */
  scriptNext(method: string, results: (ScriptedFailure | null)[]): void {
    this.scripts.set(method, [...results]);
  }

  /**
   * Pauses the next call to `method` inside the mock transport until `release()`
   * is called. `started` resolves as soon as the call enters the transport.
   */
  deferNext(method: string): { started: Promise<void>; release: () => void } {
    let onStart: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      onStart = resolve;
    });
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = this.gates.get(method) ?? [];
    list.push({ promise, onStart });
    this.gates.set(method, list);
    return { started, release };
  }

  /** Installs the recording transport on the bot. */
  install(bot: Bot): void {
    const handler = async (
      _prev: unknown,
      method: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error_code: number; description: string }> => {
      const record = payload as Record<string, unknown>;
      this.calls.push({ method, payload: record });
      const gateList = this.gates.get(method);
      if (gateList !== undefined && gateList.length > 0) {
        const gate = gateList.shift()!;
        gate.onStart();
        await gate.promise;
      }
      const scripted = this.scripts.get(method);
      if (scripted !== undefined && scripted.length > 0) {
        const next = scripted.shift();
        if (next !== null && next !== undefined) return next;
      }
      if (method === "getMe") return { ok: true, result: BOT_INFO };
      if (method === "deleteWebhook") return { ok: true, result: true };
      if (method === "answerCallbackQuery") return { ok: true, result: true };
      if (method === "sendMessage" || method === "editMessageText") {
        const text = String(record.text ?? "");
        if (text.length > 4096) {
          return { ok: false, error_code: 400, description: "message is too long" };
        }
        const messageId =
          method === "editMessageText" ? Number(record.message_id) : this.nextMessageId++;
        if (method === "editMessageText" && this.liveText.get(messageId) === text) {
          return { ok: false, error_code: 400, description: "message is not modified" };
        }
        this.liveText.set(messageId, text);
        if (method === "sendMessage") {
          this.sent.push({ messageId, chatId: Number(record.chat_id), text });
        }
        return {
          ok: true,
          result: { message_id: messageId, chat: { id: Number(record.chat_id) }, date: 1700000000, text },
        };
      }
      if (method === "getUpdates") {
        if (signal?.aborted) return { ok: true, result: [] };
        await Promise.race([
          sleep(25),
          new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        return { ok: true, result: [] };
      }
      return { ok: true, result: true };
    };
    bot.api.config.use(handler as unknown as Parameters<typeof bot.api.config.use>[0]);
  }

  byMethod(method: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  sendMessagePayloads(): string[] {
    return this.byMethod("sendMessage").map((call) => String(call.payload.text ?? ""));
  }
}

// ---------------------------------------------------------------------------
// Update builders
// ---------------------------------------------------------------------------

let updateSeq = 1;
let messageSeq = 5000;

function userBody(id: number) {
  return { id, is_bot: false, first_name: "Owner" };
}

function textUpdate(fromId: number, text: string, replyToMessageId?: number): Update {
  const messageId = ++messageSeq;
  const base = {
    message_id: messageId,
    from: userBody(fromId),
    chat: { id: CHAT_ID, type: "private" },
    date: 1700000000,
    text,
  };
  const message = replyToMessageId === undefined
    ? base
    : { ...base, reply_to_message: { message_id: replyToMessageId, date: 1700000000, text: "question" } };
  return { update_id: updateSeq++, message } as unknown as Update;
}

function nonTextUpdate(fromId: number): Update {
  return {
    update_id: updateSeq++,
    message: {
      message_id: ++messageSeq,
      from: userBody(fromId),
      chat: { id: CHAT_ID, type: "private" },
      date: 1700000000,
      sticker: { file_id: "x", file_unique_id: "x", width: 1, height: 1, is_animated: false, is_video: false, type: "regular", file_size: 1 },
    },
  } as unknown as Update;
}

function callbackUpdate(fromId: number, data: string, promptMessageId: number): Update {
  return {
    update_id: updateSeq++,
    callback_query: {
      id: `cbq_${updateSeq}`,
      from: userBody(fromId),
      message: { message_id: promptMessageId, chat: { id: CHAT_ID, type: "private" }, date: 1700000000 },
      chat_instance: "c",
      data,
    },
  } as unknown as Update;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  db: Database;
  orch: HubOrchestrator;
  runner: FakeRunner;
  channel: TelegramChannel;
  mock: TelegramMock;
  events: HubEvent[];
  wakes: { count: number };
}

interface HarnessOptions {
  chatId?: number;
  allowedUserIds?: number[];
  editThrottleMs?: number;
  approvalTimeoutMs?: number;
  runUsage?: () => Promise<string>;
  withBotInfo?: boolean;
  /** Injectable 429 backoff sleep (records delays instead of waiting). */
  sleep?: (ms: number) => Promise<void>;
  retry429CapMs?: number;
  retry429Max?: number;
  /** Log recorder (default: swallow log lines). */
  log?: (message: string) => void;
  verbosity?: TelegramVerbosity;
  language?: TelegramLanguage;
  transcribeVoice?: (
    filePath: string,
  ) => Promise<{ ok: true; text: string; backend: string } | { ok: false; error: string; hint?: string }>;
}

let activeDb: Database | null = null;

function makeHarness(scripts: TurnScript[] = [], options: HarnessOptions = {}): Harness {
  const db = openDatabase(":memory:");
  activeDb = db;
  const runner = new FakeRunner(scripts);
  const events: HubEvent[] = [];
  const wakes = { count: 0 };
  const orchDeps: HubDeps = {
    db,
    config: makeConfig(),
    secrets: [SECRET],
    runnerFactory: () => runner,
    cwd: HUB_CWD,
    timeouts: { acpIdleTimeoutMs: 60_000, approvalTimeoutMs: options.approvalTimeoutMs ?? 2_000 },
    ...(options.runUsage !== undefined ? { runUsage: options.runUsage } : {}),
  };
  const orch = new HubOrchestrator(orchDeps);
  orch.subscribe((event) => events.push(event));
  const bot = options.withBotInfo === false
    ? new Bot(TOKEN)
    : new Bot(TOKEN, { botInfo: { ...BOT_INFO } });
  const mock = new TelegramMock();
  mock.install(bot);
  const channel = new TelegramChannel({
    bot,
    orchestrator: orch,
    db,
    secrets: [SECRET],
    allowedUserIds: options.allowedUserIds ?? [OWNER_ID],
    ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
    editThrottleMs: options.editThrottleMs,
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.retry429CapMs !== undefined ? { retry429CapMs: options.retry429CapMs } : {}),
    ...(options.retry429Max !== undefined ? { retry429Max: options.retry429Max } : {}),
    ...(options.verbosity !== undefined ? { verbosity: options.verbosity } : {}),
    ...(options.language !== undefined ? { language: options.language } : {}),
    wakeDispatcher: () => {
      wakes.count += 1;
    },
    log: options.log ?? (() => {}), // failures are asserted via calls or the recorder
    ...(options.transcribeVoice !== undefined ? { transcribeVoice: options.transcribeVoice } : {}),
  });
  return { db, orch, runner, channel, mock, events, wakes };
}

afterEach(async () => {
  await sleep(30); // let enqueued queue items drain before the db closes
  if (activeDb !== null) {
    activeDb.close();
    activeDb = null;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("telegram channel", () => {
  test("allowlist: strangers trigger zero API and orchestrator calls", async () => {
    const h = makeHarness([{ text: "never" }], { chatId: CHAT_ID });
    await h.channel.handleIncomingUpdate(textUpdate(202, "hi from stranger"));

    expect(h.mock.calls).toHaveLength(0);
    expect(h.runner.prompts).toHaveLength(0);
    const rows = h.db.query("SELECT id FROM messages").all();
    expect(rows).toHaveLength(0);

    // Empty allowlist rejects everyone.
    const closed = makeHarness([], { chatId: CHAT_ID, allowedUserIds: [] });
    await closed.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "anyone"));
    expect(closed.mock.calls).toHaveLength(0);
    expect(closed.runner.prompts).toHaveLength(0);
  });

  test("allowlist: callback from a stranger leaves the approval pending", async () => {
    const h = makeHarness(
      [{ permission: { title: "Run shell", preview: `cat ${SECRET}` } }],
      { chatId: CHAT_ID, approvalTimeoutMs: 60_000 },
    );
    await h.orch.handleUserMessage("cli", "deploy please");
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const approval = h.events.find((e) => e.type === "approval_needed");
    expect(approval !== undefined).toBe(true);
    const id = (approval as { approval: { approvalId: string } }).approval.approvalId;
    const prompt = h.mock.sent.find((m) => m.text.includes("🔐 Approval required"));
    expect(prompt).toBeDefined();

    await h.channel.handleIncomingUpdate(callbackUpdate(202, `approve:${id}`, prompt!.messageId));

    expect(h.mock.byMethod("answerCallbackQuery")).toHaveLength(0);
    expect(h.runner.decisions).toEqual([]);
    const record = getApprovalRecord(h.db, id);
    expect(record?.status).toBe("pending");
  });

  test("inline approve: redacted prompt, single resolution, keyboard removed", async () => {
    const h = makeHarness(
      [{ permission: { title: "Run shell", preview: `cat file && echo ${SECRET}` } }, { text: "deployed" }],
      { chatId: CHAT_ID, approvalTimeoutMs: 60_000 },
    );
    await h.orch.handleUserMessage("cli", "deploy please");
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const approval = h.events.find((e) => e.type === "approval_needed") as {
      approval: { approvalId: string };
    };
    const id = approval.approval.approvalId;
    const prompt = h.mock.sent.find((m) => m.text.includes("🔐 Approval required"))!;
    const promptCall = h.mock.byMethod("sendMessage").find((c) => c.payload.reply_markup !== undefined)!;
    const markup = promptCall.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    expect(markup.inline_keyboard[0][0].callback_data).toBe(`approve:${id}`);
    expect(markup.inline_keyboard[0][1].callback_data).toBe(`deny:${id}`);
    expect(prompt.text).toContain("[REDACTED]");
    expect(prompt.text).toContain("Run shell");
    expect(prompt.text).not.toContain(SECRET);
    expect(prompt.text).not.toContain(TOKEN);

    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `approve:${id}`, prompt.messageId));

    expect(h.runner.decisions).toEqual(["allow"]);
    const answers = h.mock.byMethod("answerCallbackQuery");
    expect(answers).toHaveLength(1);
    expect((answers[0]!.payload.text as string)).toContain("Approved");
    const edits = h.mock.byMethod("editMessageText");
    expect(edits.some((c) => String(c.payload.text).includes("✅ Approved via Telegram"))).toBe(true);
    const edit = edits.find((c) => String(c.payload.text).includes("✅ Approved via Telegram"))!;
    expect(edit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    const record = getApprovalRecord(h.db, id);
    expect(record?.status).toBe("approved");
    expect(record?.resolvedBy).toBe("telegram");

    // Second click on the same approval: answered, not resolved twice.
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `approve:${id}`, prompt.messageId));
    const secondAnswers = h.mock.byMethod("answerCallbackQuery");
    expect(secondAnswers).toHaveLength(2);
    expect(secondAnswers[1]!.payload.text).toMatch(/already/i);
    expect(h.runner.decisions).toEqual(["allow"]);
    await h.orch.idle();
  });

  test("inline deny flow resolves with deny", async () => {
    const h = makeHarness(
      [{ permission: { title: "Run shell", preview: "ls" } }],
      { chatId: CHAT_ID, approvalTimeoutMs: 60_000 },
    );
    await h.orch.handleUserMessage("cli", "deploy please");
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const approval = h.events.find((e) => e.type === "approval_needed") as {
      approval: { approvalId: string };
    };
    const id = approval.approval.approvalId;
    const prompt = h.mock.sent.find((m) => m.text.includes("🔐 Approval required"))!;

    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${id}`, prompt.messageId));
    expect(h.runner.decisions).toEqual(["deny"]);
    const record = getApprovalRecord(h.db, id);
    expect(record?.status).toBe("denied");
  });

  test("unknown callback data answers once with Unknown action", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, "bogus:data", 4242));
    const answers = h.mock.byMethod("answerCallbackQuery");
    expect(answers).toHaveLength(1);
    expect(answers[0]!.payload.text).toBe("Unknown action");
  });

  test("reply-to-blocked routes the answer into the task and wakes the dispatcher", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const task = createTask(h.db, { title: "Pick DB", projectSlug: "demo", workflow: "single-pass", body: "" });
    blockTask(h.db, task.id, "Which DB?", "s_1");

    const sent = await h.channel.sendTaskQuestion(task.id, "Which DB?");
    expect(sent).toBe(true);
    const questionEvents = listTaskEvents(h.db, task.id).filter((e) => e.kind === BLOCKED_QUESTION_EVENT);
    expect(questionEvents).toHaveLength(1);
    const questionMessage = h.mock.sent.find((m) => m.text.includes("Which DB?"))!;
    expect(questionEvents[0]!.payload).toEqual({ chatId: CHAT_ID, messageId: questionMessage.messageId });

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "use Postgres", questionMessage.messageId));

    expect(getTask(h.db, task.id)?.status).toBe("ready");
    const unblocked = listTaskEvents(h.db, task.id).filter((e) => e.kind === "unblocked");
    expect(unblocked).toHaveLength(1);
    expect(unblocked[0]!.payload.source).toBe("telegram");
    const answers = h.db
      .query("SELECT content, role, source FROM messages WHERE content = 'use Postgres'").all();
    expect(answers).toHaveLength(1);
    expect(h.wakes.count).toBe(1);
    expect(h.runner.prompts).toHaveLength(0);
    expect(h.mock.byMethod("editMessageText").some((c) => String(c.payload.text).includes("Answered from Telegram"))).toBe(true);
  });

  test("reply to the question of an unblocked task is ignored with a notice", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const task = createTask(h.db, { title: "Pick DB", projectSlug: "demo", workflow: "single-pass", body: "" });
    blockTask(h.db, task.id, "Which DB?", "s_1");
    await h.channel.sendTaskQuestion(task.id, "Which DB?");
    // The task is no longer blocked (re-block would be needed; simulate by resolving).
    const { unblockTask } = await import("../src/kanban/state");
    unblockTask(h.db, task.id, "already answered", "cli");

    const questionMessage = h.mock.sent.find((m) => m.text.includes("Which DB?"))!;
    const callsBefore = h.mock.calls.length;
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "late answer", questionMessage.messageId));

    expect(getTask(h.db, task.id)?.status).toBe("ready");
    expect(h.wakes.count).toBe(0);
    const notice = h.mock.sendMessagePayloads().find((t) => t.includes("the reply was ignored"));
    expect(notice).toBeDefined();
    expect(notice).toContain(task.id);
    expect(h.runner.prompts).toHaveLength(0);
    expect(h.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  test("reply to an unrelated bot message is treated as a normal hub message", async () => {
    const h = makeHarness([{ text: "hub says hi" }], { chatId: CHAT_ID });
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "hello hub", 9999));
    expect(h.runner.prompts).toHaveLength(1);
    await h.orch.idle();
    await sleep(50);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("hub says hi"))).toBe(true);
  });

  test("commands: /new, /usage, /tasks route through the orchestrator; foreign bots ignored", async () => {
    const h = makeHarness([{ text: "hub reply" }], {
      chatId: CHAT_ID,
      runUsage: async () => "usage: 42%",
    });

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/new@herald_test_bot"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("Hub session reset")));

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/usage"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("usage: 42%")));

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/tasks"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("No active tasks")));

    const callsBefore = h.mock.calls.length;
    const rowsBefore = (h.db.query("SELECT id FROM messages").all() as unknown[]).length;
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/bogus@some_other_bot extra"));
    expect(h.mock.calls.length).toBe(callsBefore);
    expect((h.db.query("SELECT id FROM messages").all() as unknown[]).length).toBe(rowsBefore);
    expect(h.runner.prompts).toHaveLength(0);

    // Plain text: mirrored to the hub, not echoed back, final reply sent.
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "hello hub"));
    expect(h.runner.prompts).toHaveLength(1);
    await h.orch.idle();
    await sleep(50);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("hello hub"))).toBe(false);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("hub reply"))).toBe(true);
  });

  test("non-text message from an allowlisted user gets a hint", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    await h.channel.handleIncomingUpdate(nonTextUpdate(OWNER_ID));
    expect(h.mock.sendMessagePayloads()).toEqual(["Only text messages, voice/audio notes, photos and documents are supported."]);
  });

  test("streaming edits are throttled, final edit equals final text, no stale edits", async () => {
    const h = makeHarness(
      [{ deltas: ["a", "b", "c", "d"], deltaDelayMs: 30, text: "final reply text" }],
      { chatId: CHAT_ID, editThrottleMs: 40 },
    );
    // A cli-originated user message containing the secret is mirrored redacted.
    await h.orch.handleUserMessage("cli", `run ${SECRET} deploy`);
    await h.orch.idle();
    await sleep(260);

    expect(h.mock.sendMessagePayloads().some((t) => t.includes("[REDACTED]"))).toBe(true);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes(SECRET))).toBe(false);
    const allTexts = [
      ...h.mock.sendMessagePayloads(),
      ...h.mock.byMethod("editMessageText").map((c) => String(c.payload.text)),
    ];
    expect(allTexts.some((t) => t.includes("final reply text"))).toBe(true);

    const editsBefore = h.mock.byMethod("editMessageText").length;
    expect(editsBefore).toBeLessThanOrEqual(3);
    const lastEdit = h.mock.byMethod("editMessageText").at(-1);
    expect(lastEdit).toBeDefined();
    expect(lastEdit!.payload.text).toBe("final reply text");

    await sleep(150);
    expect(h.mock.byMethod("editMessageText").length).toBe(editsBefore);
  });

  test("start/stop: long polling resolves onStart, is idempotent and stops cleanly", async () => {
    const h = makeHarness([], { withBotInfo: false });
    await h.channel.start();
    expect(h.channel.isRunning).toBe(true);
    expect(h.mock.byMethod("getMe")).toHaveLength(1);
    expect(h.mock.byMethod("deleteWebhook")).toHaveLength(1);

    await h.channel.start(); // no-op
    expect(h.channel.isRunning).toBe(true);

    await h.channel.stop();
    expect(h.channel.isRunning).toBe(false);
    await h.channel.stop(); // idempotent
    expect(h.channel.isRunning).toBe(false);
  });

  test("long text is split into chunks under the Telegram hard limit", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const ok = await h.channel.sendNotice("lorem ipsum ".repeat(750)); // 9000 chars
    expect(ok).toBe(true);
    const messages = h.mock.sent;
    expect(messages.length).toBeGreaterThanOrEqual(2);
    for (const message of messages) {
      expect(message.text.length).toBeLessThanOrEqual(4096);
    }
    expect(messages.map((m) => m.text).join("")).toContain("lorem ipsum");
  });

  test("sendNotice without a known chat id fails without API calls; chat id is learned", async () => {
    const h = makeHarness([]);
    expect(await h.channel.sendNotice("anyone there?")).toBe(false);
    expect(h.mock.calls).toHaveLength(0);

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "hi", undefined));
    const stored = h.db.query("SELECT value FROM hub_state WHERE key = 'telegram_chat_id'").get() as
      | { value: string }
      | null;
    expect(stored?.value).toBe(String(CHAT_ID));

    expect(await h.channel.sendNotice("now I can talk")).toBe(true);
    expect(h.mock.sent.every((m) => m.chatId === CHAT_ID)).toBe(true);
  });

  test("turn_error delivers exactly one failure message", async () => {
    const h = makeHarness([{ throw: new Error("boom") }], { chatId: CHAT_ID });
    await h.orch.handleUserMessage("cli", "break it");
    await h.orch.idle();
    await sleep(120);

    const matching = [
      ...h.mock.sendMessagePayloads(),
      ...h.mock.byMethod("editMessageText").map((c) => String(c.payload.text)),
    ].filter((t) => t.includes("Turn failed: boom"));
    expect(matching).toHaveLength(1);
  });

  // ------------------------------------------------ fence-safe chunking

  const fencePattern = /^\s*(`{3,}|~{3,})/;
  const countFenceLines = (text: string): number =>
    text.split("\n").filter((line) => fencePattern.test(line)).length;

  function makeFencedText(): { text: string; codeBody: string } {
    const codeBody = Array.from(
      { length: 200 },
      (_, i) => `const value${i} = ${i} * 3; // compute value number ${i}`,
    ).join("\n");
    const text = [
      "# Report",
      "",
      "Prose before the fenced block.",
      "",
      "```js",
      codeBody,
      "```",
      "",
      "Trailing prose after the code block.",
      "tail line",
    ].join("\n");
    return { text, codeBody };
  }

  test("splitMessage cuts around fenced code blocks with balanced fences", () => {
    const { text, codeBody } = makeFencedText();
    expect(text.length).toBeGreaterThan(6000);
    // The opening fence sits well before the default limit so the natural cut
    // would land inside the block.
    expect(text.indexOf("```js")).toBeLessThan(100);

    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3800);
      expect(countFenceLines(chunk) % 2).toBe(0);
    }

    // Stripping every fence line and re-joining keeps the code body intact.
    const stripped = chunks
      .map((chunk) => chunk.split("\n").filter((line) => !fencePattern.test(line)).join("\n"))
      .join("\n");
    expect(stripped).toContain(codeBody);
  });

  test("sendNotice of fenced text sends payloads under the hard limit with balanced fences", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const { text, codeBody } = makeFencedText();
    const ok = await h.channel.sendNotice(text);
    expect(ok).toBe(true);

    const payloads = h.mock.sendMessagePayloads();
    expect(payloads.length).toBeGreaterThan(1);
    for (const payload of payloads) {
      expect(payload.length).toBeLessThanOrEqual(4096);
      expect(countFenceLines(payload) % 2).toBe(0);
    }
    const stripped = payloads
      .map((payload) => payload.split("\n").filter((line) => !fencePattern.test(line)).join("\n"))
      .join("\n");
    expect(stripped).toContain(codeBody);
  });

  // ------------------------------------------------------- 429 handling

  const tooManyRequests = (retryAfter: number) => ({
    ok: false as const,
    error_code: 429,
    description: `Too Many Requests: retry after ${retryAfter}`,
    parameters: { retry_after: retryAfter },
  });

  test("429 with retry_after is retried with capped sleeps and then succeeds", async () => {
    const sleeps: number[] = [];
    const h = makeHarness([], {
      chatId: CHAT_ID,
      retry429CapMs: 3000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    h.mock.scriptNext("sendMessage", [tooManyRequests(2), tooManyRequests(7), null]);

    const ok = await h.channel.sendNotice("hello retry");
    expect(ok).toBe(true);
    expect(h.mock.sent).toHaveLength(1);
    expect(sleeps).toEqual([2000, 3000]);
  });

  test("429 forever exhausts retries and sendNotice resolves false", async () => {
    const sleeps: number[] = [];
    const h = makeHarness([], {
      chatId: CHAT_ID,
      retry429Max: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    h.mock.scriptNext("sendMessage", [
      tooManyRequests(1),
      tooManyRequests(1),
      tooManyRequests(1),
      tooManyRequests(1),
    ]);

    const ok = await h.channel.sendNotice("hello doomed");
    expect(ok).toBe(false);
    expect(h.mock.byMethod("sendMessage")).toHaveLength(3);
    expect(h.mock.sent).toHaveLength(0);
    expect(sleeps).toHaveLength(2);
  });

  test("editMessageText 400 'message is not modified' is success without retry or log", async () => {
    const logs: string[] = [];
    const h = makeHarness(
      [{ deltas: ["alpha ", "beta", "gamma"], deltaDelayMs: 30, text: "alpha beta gamma FINAL" }],
      { chatId: CHAT_ID, editThrottleMs: 40, log: (m) => logs.push(m) },
    );
    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
      { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
    ]);

    await h.orch.handleUserMessage("cli", "stream please");
    await h.orch.idle();
    await sleep(250);

    // Exactly ONE edit (no plain-text retry), and no error was logged.
    const edits = h.mock.byMethod("editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload.text).toBe("alpha beta gamma FINAL");
    expect(logs.some((m) => m.includes("editMessageText failed"))).toBe(false);
    await sleep(100);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(1);
  });

  // --------------------------------------- concurrent approve/deny clicks

  test("rapid approve then deny clicks resolve once and never double-edit the prompt", async () => {
    const h = makeHarness(
      [{ permission: { title: "Run shell", preview: "ls" } }, { text: "deployed" }],
      { chatId: CHAT_ID, approvalTimeoutMs: 60_000 },
    );
    await h.orch.handleUserMessage("cli", "deploy please");
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const approval = h.events.find((e) => e.type === "approval_needed") as {
      approval: { approvalId: string };
    };
    const id = approval.approval.approvalId;
    const prompt = h.mock.sent.find((m) => m.text.includes("🔐 Approval required"))!;

    // Two clicks racing for the same approval.
    await Promise.all([
      h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `approve:${id}`, prompt.messageId)),
      h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${id}`, prompt.messageId)),
    ]);
    await sleep(80); // let the queued prompt edits drain

    // Exactly one resolution and one "already resolved" toast.
    expect(h.runner.decisions).toEqual(["allow"]);
    const answers = h.mock.byMethod("answerCallbackQuery");
    expect(answers).toHaveLength(2);
    expect(answers.some((c) => String(c.payload.text).includes("Approved"))).toBe(true);
    expect(answers.some((c) => c.payload.text === "Already resolved elsewhere")).toBe(true);

    // Exactly one prompt edit, showing approval, keyboard removed, no
    // "(already resolved)" appended by the losing click.
    const approvedEdits = h.mock
      .byMethod("editMessageText")
      .filter((c) => String(c.payload.text).includes("Approved via Telegram"));
    expect(approvedEdits).toHaveLength(1);
    expect(approvedEdits[0]!.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(
      h.mock.byMethod("editMessageText").some((c) => String(c.payload.text).includes("(already resolved)")),
    ).toBe(false);
    expect(getApprovalRecord(h.db, id)?.status).toBe("approved");
    await h.orch.idle();
  });

  test("renders escaped reason + 4 scoped inline buttons when suggestedRule is present and handles approve_session/approve_always", async () => {
    const h = makeHarness([{ text: "done" }], { chatId: CHAT_ID, approvalTimeoutMs: 60_000 });
    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "mcp__docs__search",
      kind: "tool",
      preview: "query",
      reason: "Policy <ask>",
      suggestedRule: { kind: "mcp_tool", key: "docs:search" },
    });
    const sent = await h.channel.sendApprovalPrompt(pending);
    expect(sent).toBe(true);
    const call = h.mock.byMethod("sendMessage").at(-1)!;
    const text = String(call.payload.text);
    expect(text).toContain("Reason: Policy &lt;ask&gt;");
    expect(text).toContain("Rule: mcp docs:search");
    const keyboard = (call.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(keyboard).toHaveLength(2);
    expect(keyboard[0]!.map((b) => b.callback_data)).toEqual([
      `approve_once:${pending.approvalId}`,
      `approve_session:${pending.approvalId}`,
    ]);
    expect(keyboard[1]!.map((b) => b.callback_data)).toEqual([
      `approve_always:${pending.approvalId}`,
      `deny:${pending.approvalId}`,
    ]);

    const waiter = h.orch.approvalBroker.waitDecisionWithScope(pending.approvalId, 5000);
    await h.channel.handleIncomingUpdate(
      callbackUpdate(OWNER_ID, `approve_session:${pending.approvalId}`, 1),
    );
    expect(await waiter).toEqual({ decision: "allow", scope: "session" });
  });

  test("logs missing chat id warning only once across multiple outbound drops", async () => {
    const logs: string[] = [];
    const h = makeHarness([{ text: "done" }], { log: (m) => logs.push(m) });
    expect(await h.channel.sendNotice("first drop")).toBe(false);
    expect(await h.channel.sendNotice("second drop")).toBe(false);
    expect(await h.channel.sendNotice("third drop")).toBe(false);
    expect(logs.filter((l) => l.includes("no chat id bound yet"))).toHaveLength(1);
  });

  test("transcribes inbound voice message and routes transcript to orchestrator (v0.9.1)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as unknown as typeof fetch;
    try {
      const h = makeHarness([{ text: "queued task" }], {
        transcribeVoice: async () => ({ ok: true, text: "Run tests on api-server", backend: "mock" }),
      });
      await h.channel.handleIncomingUpdate({
        update_id: 901,
        message: {
          message_id: 55,
          date: 1700000000,
          chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
          from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
          voice: { file_id: "vf_1", file_unique_id: "vu_1", duration: 3, file_size: 3 },
        },
      } as unknown as Parameters<typeof h.channel.handleIncomingUpdate>[0]);
      await new Promise((r) => setTimeout(r, 80));
      const payloads = h.mock.sendMessagePayloads().join("\n");
      expect(payloads).toContain("Run tests on api-server");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // ----------------------------------------- preview / queue microtask races

  test("turn_completed while preview sendMessage is in flight edits the preview instead of sending a duplicate", async () => {
    let allowTurnComplete: () => void = () => {};
    const turnReadyToComplete = new Promise<void>((resolve) => {
      allowTurnComplete = resolve;
    });

    const h = makeHarness(
      [
        {
          deltas: ["partial preview"],
          beforeComplete: () => turnReadyToComplete,
          text: "final complete reply",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 10 },
    );

    const sendGate = h.mock.deferNext("sendMessage");

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "hello"));
    await sendGate.started;
    expect(h.mock.byMethod("sendMessage")).toHaveLength(1);
    expect(h.mock.byMethod("sendMessage")[0]!.payload.text).toBe("partial preview");

    // Emit turn_completed while preview sendMessage is still in flight so
    // deliverTurnFinal() is queued directly behind it on queueTail.
    allowTurnComplete();
    await h.orch.idle();
    expect(h.events.some((e) => e.type === "turn_completed")).toBe(true);

    // Resolve the deferred preview sendMessage.
    sendGate.release();
    await pollUntil(
      () => h.mock.byMethod("editMessageText").length >= 1 || h.mock.byMethod("sendMessage").length >= 2,
    );
    await sleep(30);

    // Exactly 1 sendMessage (preview) + 1 editMessageText (final) — never 2 sendMessage calls.
    const sends = h.mock.byMethod("sendMessage");
    const edits = h.mock.byMethod("editMessageText");
    expect(sends).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload.message_id).toBe(h.mock.sent[0]!.messageId);
    expect(edits[0]!.payload.text).toBe("final complete reply");
  });

  test("turn_error while preview sendMessage is in flight edits the preview instead of sending a duplicate", async () => {
    let allowTurnFail: () => void = () => {};
    const turnReadyToFail = new Promise<void>((resolve) => {
      allowTurnFail = resolve;
    });

    const h = makeHarness(
      [
        {
          deltas: ["partial before crash"],
          beforeComplete: () => turnReadyToFail,
          throw: new Error("boom"),
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 10 },
    );

    const sendGate = h.mock.deferNext("sendMessage");

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "break it"));
    await sendGate.started;
    expect(h.mock.byMethod("sendMessage")).toHaveLength(1);

    allowTurnFail();
    await h.orch.idle();
    expect(h.events.some((e) => e.type === "turn_error")).toBe(true);
    // Let the queueMicrotask in handleHubEvent(turn_error) enqueue deliverTurnError.
    await Promise.resolve();

    sendGate.release();
    await pollUntil(
      () => h.mock.byMethod("editMessageText").length >= 1 || h.mock.byMethod("sendMessage").length >= 2,
    );
    await sleep(30);

    const sends = h.mock.byMethod("sendMessage");
    const edits = h.mock.byMethod("editMessageText");
    expect(sends).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload.message_id).toBe(h.mock.sent[0]!.messageId);
    expect(String(edits[0]!.payload.text)).toContain("Turn failed: boom");
  });

  test("turn_completed while preview editMessageText is in flight skips redundant final edit", async () => {
    let allowEditComplete: () => void = () => {};
    const waitForEditStart = new Promise<void>((resolve) => {
      allowEditComplete = resolve;
    });

    const h = makeHarness(
      [
        {
          deltas: ["hello"],
          beforeComplete: async (emitDelta) => {
            await pollUntil(() => h.mock.sent.length === 1);
            emitDelta(" world");
            await waitForEditStart;
          },
          text: "hello world",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 10 },
    );

    const editGate = h.mock.deferNext("editMessageText");
    void editGate.started.then(() => allowEditComplete());

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "hello"));
    await h.orch.idle();
    expect(h.events.some((e) => e.type === "turn_completed")).toBe(true);

    editGate.release();
    await sleep(40);

    expect(h.mock.byMethod("sendMessage")).toHaveLength(1);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(1);
    expect(h.mock.byMethod("editMessageText")[0]!.payload.text).toBe("hello world");
  });

  test("delayed answerCallbackQuery on first approve click still prevents second click from double-editing prompt", async () => {
    const h = makeHarness(
      [{ permission: { title: "Run shell", preview: "ls" }, text: "deployed" }],
      { chatId: CHAT_ID, approvalTimeoutMs: 60_000 },
    );
    await h.orch.handleUserMessage("cli", "deploy please");
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const approval = h.events.find((e) => e.type === "approval_needed") as {
      approval: { approvalId: string };
    };
    const id = approval.approval.approvalId;
    const prompt = h.mock.sent.find((m) => m.text.includes("🔐 Approval required"))!;

    const firstAnswerGate = h.mock.deferNext("answerCallbackQuery");
    const firstClick = h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `approve:${id}`, prompt.messageId));
    await firstAnswerGate.started;

    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${id}`, prompt.messageId));
    firstAnswerGate.release();
    await firstClick;
    await sleep(40);

    const edits = h.mock.byMethod("editMessageText");
    expect(edits).toHaveLength(1);
    expect(String(edits[0]!.payload.text)).toContain("✅ Approved via Telegram");
    expect(String(edits[0]!.payload.text)).not.toContain("(already resolved)");
    await h.orch.idle();
  });

  // ----------------------------------------- verbosity & compact formatting

  test("verbosity normal suppresses task_started, recovered, curator, and reflection notices while keeping full rows in hub.db", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal" });
    const task = createTask(h.db, { title: "Ship feature", projectSlug: "demo", workflow: "single-pass", body: "" });

    const suppressedNotices = [
      `▶ Task ${task.id} started (demo): Ship feature`,
      "Recovered 2 task(s) after daemon restart",
      "Recovered 1 interrupted task(s) -> ready",
      "🧹 Curator: 1 stale, 0 archived, consolidation skipped",
      `🎓 Skills updated after ${task.id}: + retry-timeout (created)`,
      "🎓 Skill proposal p_01: retry-timeout (create) — herald skill proposals apply p_01 | drop p_01",
      "Project fact learned (demo): «run bun test» — undo: herald skill rollback memory/project/demo --entry e_1",
    ];
    for (const notice of suppressedNotices) {
      h.orch.postSystemMessage(notice);
    }
    await sleep(60);

    // None of the background notices reach Telegram in "normal" mode.
    expect(h.mock.sent).toHaveLength(0);
    // Full messages remain untouched in hub.db for Web UI and CLI.
    const stored = (
      h.db.query("SELECT content FROM messages ORDER BY id ASC").all() as Array<{ content: string }>
    ).map((row) => row.content);
    expect(stored).toEqual(suppressedNotices);

    // Done and wave notices ARE delivered compactly in "normal" mode.
    const doneFull = `Task ${task.id} done (demo): Ship feature · branch: herald/${task.id} (pushed)\n\nImplemented cleanly with tests.\n\nCommits:\n• abc1234 feat: ship feature`;
    h.orch.postSystemMessage(doneFull);
    h.orch.postSystemMessage("🏁 Wave w1 finished: 2 done, 0 failed, 0 cancelled");
    await pollUntil(() => h.mock.sent.length === 2);

    const doneCard = h.mock.sent[0]!.text;
    expect(doneCard).toStartWith("✅ Done (demo): Ship feature");
    expect(doneCard).toContain("Implemented cleanly with tests.");
    expect(doneCard.split("\n").length).toBeLessThanOrEqual(3);
    expect(doneCard).not.toStartWith(`Task ${task.id}`);
    expect(doneCard).not.toStartWith(task.id);

    const waveCard = h.mock.sent[1]!.text;
    expect(waveCard).toBe("🏁 Wave w1 finished: 2 done, 0 failed, 0 cancelled");

    // Full done notice (with commits) remains untouched in hub.db.
    const storedDone = h.db
      .query("SELECT content FROM messages WHERE content LIKE ?")
      .get(`Task ${task.id} done%`) as { content: string } | null;
    expect(storedDone?.content).toBe(doneFull);
  });

  test("verbosity quiet suppresses done and background notices, keeping only actionable events", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "quiet" });
    const task = createTask(h.db, { title: "Fix billing", projectSlug: "demo", workflow: "gated", body: "" });
    blockTask(h.db, task.id, "Use staging key?", "s_1");

    h.orch.postSystemMessage(`▶ Task ${task.id} started (demo): Fix billing`);
    h.orch.postSystemMessage("Recovered 1 task(s) after daemon restart");
    h.orch.postSystemMessage("🧹 Curator: 0 stale, 0 archived, consolidation noop");
    h.orch.postSystemMessage(`🎓 Skills updated after ${task.id}: + billing (created)`);
    h.orch.postSystemMessage(`Task ${task.id} done (demo): Fix billing\n\nAll green.`);
    await sleep(60);
    expect(h.mock.sent).toHaveLength(0);

    // Actionable events: failed, blocked, wave finished, approval_needed.
    h.orch.postSystemMessage(`Task ${task.id} failed: Push rejected`);
    h.orch.postSystemMessage("🏁 Wave w2 finished: 1 done, 1 failed, 0 cancelled");
    await h.channel.sendTaskQuestion(task.id, "Use staging key?");
    h.orch.approvalBroker.register({
      taskId: task.id,
      title: "Run shell",
      kind: "tool",
      preview: "git push origin main",
    });
    await pollUntil(() => h.mock.sent.length === 4);

    const texts = h.mock.sent.map((m) => m.text);
    expect(texts.some((t) => t.startsWith("❌ Failed (demo): Fix billing") && t.includes("Push rejected"))).toBe(true);
    expect(texts.some((t) => t === "🏁 Wave w2 finished: 1 done, 1 failed, 0 cancelled")).toBe(true);
    expect(texts.some((t) => t.startsWith("❓ Blocked (demo): Fix billing") && t.includes("Use staging key?"))).toBe(true);
    expect(texts.some((t) => t.includes("🔐 Approval required"))).toBe(true);
  });

  test("verbosity verbose preserves legacy untruncated notices and approval previews", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "verbose" });
    const task = createTask(h.db, { title: "Big task", projectSlug: "demo", workflow: "gated", body: "" });
    const longReport = `Blocking issue detail. ${"x".repeat(1200)}`;
    const longScript = `#!/bin/sh\n${"echo line\n".repeat(200)}`;

    h.orch.postSystemMessage(`▶ Task ${task.id} started (demo): Big task`);
    h.orch.postSystemMessage("Recovered 1 task(s) after daemon restart");
    h.orch.postSystemMessage("🧹 Curator: 0 stale, 0 archived, consolidation skipped");
    h.orch.postSystemMessage(`🎓 Skills updated after ${task.id}: + test-skill (created)`);
    h.orch.postSystemMessage(`Task ${task.id} failed: ${longReport}`);
    await h.channel.sendTaskQuestion(task.id, longReport);
    h.orch.approvalBroker.register({
      taskId: task.id,
      title: "Run shell",
      kind: "tool",
      preview: longScript,
    });
    await pollUntil(() => h.mock.sent.length === 7);

    const texts = h.mock.sent.map((m) => m.text);
    expect(texts).toContain(`▶ Task ${task.id} started (demo): Big task`);
    expect(texts).toContain("Recovered 1 task(s) after daemon restart");
    expect(texts).toContain("🧹 Curator: 0 stale, 0 archived, consolidation skipped");
    expect(texts).toContain(`🎓 Skills updated after ${task.id}: + test-skill (created)`);
    expect(texts.some((t) => t === `Task ${task.id} failed: ${longReport}`)).toBe(true);
    expect(texts.some((t) => t === `❓ Task ${task.id} is blocked\n\n${longReport}`)).toBe(true);
    const approvalText = texts.find((t) => t.includes("🔐 Approval required"))!;
    expect(approvalText.length).toBeGreaterThan(1500);
    expect(approvalText).not.toContain("… (truncated)");
  });

  test("truncates long blocked/failed judge reports and done summaries with Details hint while keeping full content in hub.db", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal" });
    const task = createTask(h.db, { title: "Add OAuth", projectSlug: "demo", workflow: "gated", body: "" });
    const judgeIssues = Array.from(
      { length: 40 },
      (_, i) => `${i + 1}. Missing validation check in src/auth/handler.ts line ${i + 10}.`,
    ).join("\n");
    const fullJudgeBlock = `⏸ Task ${task.id} (demo) blocked — Add OAuth: Judge did not pass after 2 round(s). Blocking issues:\n${judgeIssues}`;
    expect(fullJudgeBlock.length).toBeGreaterThan(1800);

    blockTask(h.db, task.id, fullJudgeBlock, "s_judge");
    const sentBlocked = await h.channel.sendTaskQuestion(task.id, fullJudgeBlock);
    expect(sentBlocked).toBe(true);

    const blockedMsg = h.mock.sent[0]!.text;
    const blockedLines = blockedMsg.split("\n");
    expect(blockedLines).toHaveLength(3);
    expect(blockedLines[0]).toBe("❓ Blocked (demo): Add OAuth");
    expect(blockedLines[0]).not.toContain(task.id);
    expect(blockedLines[1]!.length).toBeLessThanOrEqual(352);
    expect(blockedLines[1]).toEndWith("…");
    expect(blockedLines[1]).toContain("Judge did not pass after 2 round(s).");
    expect(blockedLines[2]).toBe(`Details: herald task show ${task.id}`);
    expect(blockedMsg.length).toBeLessThan(500);

    // Full judge report remains untouched in hub.db.
    expect(getTask(h.db, task.id)?.resultSummary).toBe(fullJudgeBlock);
    const dbBlockedRow = h.db
      .query("SELECT content FROM messages WHERE task_id = ?")
      .get(task.id) as { content: string } | null;
    expect(dbBlockedRow?.content).toBe(fullJudgeBlock);

    // Long failed notice is also compacted with Details hint, full text kept in hub.db.
    const fullFailed = `Task ${task.id} failed: ${judgeIssues}`;
    h.orch.postSystemMessage(fullFailed);
    await pollUntil(() => h.mock.sent.length === 2);
    const failedMsg = h.mock.sent[1]!.text;
    const failedLines = failedMsg.split("\n");
    expect(failedLines).toHaveLength(3);
    expect(failedLines[0]).toBe("❌ Failed (demo): Add OAuth");
    expect(failedLines[1]!.length).toBeLessThanOrEqual(352);
    expect(failedLines[1]).toEndWith("…");
    expect(failedLines[2]).toBe(`Details: herald task show ${task.id}`);
    const dbFailedRow = h.db
      .query("SELECT content FROM messages WHERE content = ?")
      .get(fullFailed) as { content: string } | null;
    expect(dbFailedRow?.content).toBe(fullFailed);

    // Long done notice is also compacted with Details hint.
    const fullDone = `Task ${task.id} done (demo): Add OAuth · branch: herald/${task.id} (pushed)\n\n${judgeIssues}\n\nCommits:\n• deadbee feat: add oauth`;
    h.orch.postSystemMessage(fullDone);
    await pollUntil(() => h.mock.sent.length === 3);
    const doneMsg = h.mock.sent[2]!.text;
    const doneLines = doneMsg.split("\n");
    expect(doneLines).toHaveLength(3);
    expect(doneLines[0]).toBe("✅ Done (demo): Add OAuth");
    expect(doneLines[1]!.length).toBeLessThanOrEqual(352);
    expect(doneLines[1]).toEndWith("…");
    expect(doneLines[2]).toBe(`Details: herald task show ${task.id}`);
  });

  test("truncates long approval previews to ~300 chars with suffix in normal and quiet modes without leaking secrets", async () => {
    const inlineScript = `#!/usr/bin/env bash\nset -euo pipefail\n${"echo 'deploying step'\n".repeat(12)}TOKEN=${SECRET}\n${"echo 'tail payload'\n".repeat(250)}`;
    expect(inlineScript.length).toBeGreaterThan(5000);

    for (const verbosity of ["normal", "quiet"] as const) {
      const h = makeHarness([], { chatId: CHAT_ID, verbosity });
      const task = createTask(h.db, { title: "Deploy script", projectSlug: "demo", workflow: "gated", body: "" });
      h.orch.approvalBroker.register({
        taskId: task.id,
        title: "Run shell",
        kind: "tool",
        preview: inlineScript,
      });
      await pollUntil(() => h.mock.sent.length === 1);
      const text = h.mock.sent[0]!.text;
      const codeMatch = /<pre><code>([\s\S]*)<\/code><\/pre>/.exec(text);
      expect(codeMatch).not.toBeNull();
      const renderedPreview = codeMatch![1]!;
      expect(renderedPreview).toEndWith("… (truncated)");
      expect(renderedPreview.length).toBeLessThanOrEqual(340);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("tail payload");
      expect(text).toContain("🔐 Approval required");
      h.db.close();
      activeDb = null;
    }
  });

  test("reply-to-blocked resolves the right task in compact normal and quiet modes", async () => {
    for (const verbosity of ["normal", "quiet"] as const) {
      const h = makeHarness([], { chatId: CHAT_ID, verbosity });
      const task = createTask(h.db, { title: "Migrate schema", projectSlug: "demo", workflow: "gated", body: "" });
      const longReport = `⏸ Task ${task.id} (demo) blocked — Migrate schema: Judge did not pass after 2 round(s). Blocking issues:\n${"Migration needs backfill decision. ".repeat(60)}`;
      blockTask(h.db, task.id, longReport, "s_compact");

      const sent = await h.channel.sendTaskQuestion(task.id, longReport);
      expect(sent).toBe(true);
      expect(h.mock.sent).toHaveLength(1);
      const compactCard = h.mock.sent[0]!;
      expect(compactCard.text).toStartWith("❓ Blocked (demo): Migrate schema");
      expect(compactCard.text).toContain(`Details: herald task show ${task.id}`);

      const questionEvents = listTaskEvents(h.db, task.id).filter((e) => e.kind === BLOCKED_QUESTION_EVENT);
      expect(questionEvents).toHaveLength(1);
      expect(questionEvents[0]!.payload).toEqual({ chatId: CHAT_ID, messageId: compactCard.messageId });

      await h.channel.handleIncomingUpdate(
        textUpdate(OWNER_ID, "Backfill lazily on read", compactCard.messageId),
      );

      expect(getTask(h.db, task.id)?.status).toBe("ready");
      const unblocked = listTaskEvents(h.db, task.id).filter((e) => e.kind === "unblocked");
      expect(unblocked).toHaveLength(1);
      expect(unblocked[0]!.payload.source).toBe("telegram");
      expect(h.wakes.count).toBe(1);
      expect(h.runner.prompts).toHaveLength(0);
      h.db.close();
      activeDb = null;
    }
  });

  test("updateVerbosity switches filtering dynamically", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal" });
    const task = createTask(h.db, { title: "Toggle test", projectSlug: "demo", workflow: "single-pass", body: "" });

    expect(await h.channel.sendNotice(`▶ Task ${task.id} started (demo): Toggle test`)).toBe(false);
    expect(await h.channel.sendNotice(`Task ${task.id} done (demo): Toggle test\n\nOk`)).toBe(true);
    expect(h.mock.sent).toHaveLength(1);

    h.channel.updateVerbosity("quiet");
    expect(await h.channel.sendNotice(`Task ${task.id} done (demo): Toggle test\n\nOk`)).toBe(false);
    expect(h.mock.sent).toHaveLength(1);

    h.channel.updateVerbosity("verbose");
    expect(await h.channel.sendNotice(`▶ Task ${task.id} started (demo): Toggle test`)).toBe(true);
    expect(h.mock.sent).toHaveLength(2);
    expect(h.mock.sent[1]!.text).toBe(`▶ Task ${task.id} started (demo): Toggle test`);
  });

  // ----------------------------------------- telegram.language i18n

  test("all 11 locales have complete, non-empty keys and placeholder parity with en", () => {
    const expectedLocales: readonly TelegramLanguage[] = ["en", "ru", "es", "de", "fr", "it", "pt", "nl", "pl", "zh-cn", "zh-tw"];
    expect([...TELEGRAM_LANGUAGES]).toEqual([...expectedLocales]);
    expect(Object.keys(TELEGRAM_I18N).sort()).toEqual([...expectedLocales].sort());

    const enKeys = Object.keys(TELEGRAM_I18N.en).sort();
    const placeholders = (value: string): string[] =>
      [...new Set([...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!))].sort();

    for (const locale of TELEGRAM_LANGUAGES) {
      const dict = TELEGRAM_I18N[locale];
      expect(Object.keys(dict).sort(), `${locale} keys`).toEqual(enKeys);
      for (const key of enKeys as Array<keyof typeof TELEGRAM_I18N.en>) {
        const value = dict[key];
        expect(typeof value, `${locale}.${key} type`).toBe("string");
        expect(value.trim().length, `${locale}.${key} non-empty`).toBeGreaterThan(0);
        expect(placeholders(value), `${locale}.${key} placeholders`).toEqual(placeholders(TELEGRAM_I18N.en[key]));
      }
    }
  });

  test("getTelegramStrings falls back to en for unknown or prototype values and formatTemplate avoids double interpolation", () => {
    expect(getTelegramStrings(undefined)).toBe(TELEGRAM_I18N.en);
    expect(getTelegramStrings("jp")).toBe(TELEGRAM_I18N.en);
    expect(getTelegramStrings("toString")).toBe(TELEGRAM_I18N.en);
    expect(getTelegramStrings("__proto__")).toBe(TELEGRAM_I18N.en);
    expect(getTelegramStrings("ru")).toBe(TELEGRAM_I18N.ru);

    expect(formatTemplate("{a} and {b}", { a: "{b}", b: "$&" })).toBe("{b} and $&");
  });

  test("renders Russian approval cards, buttons, resolution suffixes, toasts, and compact notices while keeping technical values untouched", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal", language: "ru", approvalTimeoutMs: 60_000 });
    const task = createTask(h.db, { title: "Fix auth", projectSlug: "demo", workflow: "gated", body: "" });
    const longBody = "Issue line in src/auth.ts. ".repeat(30);

    // Scoped approval card (4 buttons)
    const pending = h.orch.approvalBroker.register({
      taskId: task.id,
      title: "run_command",
      kind: "tool",
      preview: `git push origin main\n${"echo step\n".repeat(60)}`,
      reason: "Policy <ask>",
      suggestedRule: { kind: "mcp_tool", key: "docs:search" },
    });
    expect(await h.channel.sendApprovalPrompt(pending)).toBe(true);
    const approvalCall = h.mock.byMethod("sendMessage").at(-1)!;
    const approvalText = String(approvalCall.payload.text);
    expect(approvalText).toContain("🔐 Требуется подтверждение");
    expect(approvalText).toContain(`Контекст: задача ${task.id}`);
    expect(approvalText).toContain("Инструмент: run_command");
    expect(approvalText).toContain("Причина: Policy &lt;ask&gt;");
    expect(approvalText).toContain("Правило: mcp docs:search");
    expect(approvalText).toContain("… (обрезано)");
    expect(approvalText).toContain(`Терминал: /approve ${pending.approvalId} | /deny ${pending.approvalId}`);
    const kb = (approvalCall.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard;
    expect(kb[0]!.map((b) => b.text)).toEqual(["✅ Один раз", "🔁 На сессию"]);
    expect(kb[1]!.map((b) => b.text)).toEqual(["💾 Всегда", "❌ Отклонить"]);

    // Approve callback toast & resolution suffix
    const promptMsgId = h.mock.sent.at(-1)!.messageId;
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `approve_once:${pending.approvalId}`, promptMsgId));
    await sleep(40);
    expect(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text).toBe("✅ Одобрено");
    expect(String(h.mock.byMethod("editMessageText").at(-1)!.payload.text)).toContain("✅ Одобрено через Telegram");

    // Duplicate click gets localized already-resolved toast
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${pending.approvalId}`, promptMsgId));
    expect(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text).toBe("Уже решено в другом месте");

    // Compact done / failed / blocked / wave notices
    expect(await h.channel.sendNotice(`Task ${task.id} done (demo): Fix auth · branch: feat/auth\n\n${longBody}`)).toBe(true);
    expect(await h.channel.sendNotice(`Task ${task.id} failed (demo): ${longBody}`)).toBe(true);
    expect(await h.channel.sendNotice(`⏸ Task ${task.id} blocked (demo): ${longBody}`)).toBe(true);
    expect(await h.channel.sendNotice("🏁 Wave w7 finished: 3 done, 1 failed, 0 cancelled")).toBe(true);

    const last4 = h.mock.sent.slice(-4).map((m) => m.text);
    expect(last4[0]).toStartWith("✅ Готово (demo): Fix auth");
    expect(last4[0]).toContain(`Подробнее: herald task show ${task.id}`);
    expect(last4[1]).toStartWith("❌ Ошибка (demo): Fix auth");
    expect(last4[1]).toContain(`Подробнее: herald task show ${task.id}`);
    expect(last4[2]).toStartWith("❓ Заблокирована (demo): Fix auth");
    expect(last4[2]).toContain(`Подробнее: herald task show ${task.id}`);
    expect(last4[3]).toBe("🏁 Волна w7 завершена: 3 готово, 1 ошибок, 0 отменено");

    // Non-text hint
    await h.channel.handleIncomingUpdate(nonTextUpdate(OWNER_ID));
    expect(h.mock.sent.at(-1)!.text).toBe(TELEGRAM_I18N.ru.nonTextHint);
  });

  test("renders zh-cn approval card, buttons, deny resolution, and compact notices and supports updateLanguage", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal", language: "zh-cn", approvalTimeoutMs: 60_000 });
    const task = createTask(h.db, { title: "Ship i18n", projectSlug: "demo", workflow: "gated", body: "" });

    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "ls -la",
    });
    expect(await h.channel.sendApprovalPrompt(pending)).toBe(true);
    const approvalCall = h.mock.byMethod("sendMessage").at(-1)!;
    const approvalText = String(approvalCall.payload.text);
    expect(approvalText).toContain("🔐 需要审批");
    expect(approvalText).toContain("范围: Hub 对话轮次");
    expect(approvalText).toContain("工具: Run shell");
    const kb = (approvalCall.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard;
    expect(kb[0]!.map((b) => b.text)).toEqual(["✅ 批准一次", "❌ 拒绝"]);

    const promptMsgId = h.mock.sent.at(-1)!.messageId;
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${pending.approvalId}`, promptMsgId));
    await sleep(40);
    expect(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text).toBe("❌ 已拒绝");
    expect(String(h.mock.byMethod("editMessageText").at(-1)!.payload.text)).toContain("❌ 已通过 Telegram 拒绝");

    expect(await h.channel.sendNotice(`Task ${task.id} done (demo): Ship i18n\n\nAll tests pass.`)).toBe(true);
    expect(h.mock.sent.at(-1)!.text).toStartWith("✅ 已完成 (demo): Ship i18n");
    expect(await h.channel.sendNotice("🏁 Wave w9 finished: 2 done, 0 failed, 1 cancelled")).toBe(true);
    expect(h.mock.sent.at(-1)!.text).toBe("🏁 批次 w9 已完成：2 完成，0 失败，1 取消");

    // Dynamic language switch via updateLanguage
    h.channel.updateLanguage("es");
    expect(await h.channel.sendNotice("🏁 Wave w9 finished: 2 done, 0 failed, 1 cancelled")).toBe(true);
    expect(h.mock.sent.at(-1)!.text).toBe("🏁 Oleada w9 finalizada: 2 completadas, 0 fallidas, 1 canceladas");
  });

  test("resolving a near-4096-char approval prompt truncates HTML cleanly under 4096 chars and clears inline keyboard", async () => {
    const logs: string[] = [];
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "verbose", log: (m) => logs.push(m) });
    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      reason: "Check policy ".repeat(75), // ~975 chars
      preview: `cmd && echo ${"<val>&".repeat(600)}`, // clamped to 3000 chars with entities
    });
    const sent = await h.channel.sendApprovalPrompt(pending);
    expect(sent).toBe(true);
    const lastSent = h.mock.sent.at(-1)!;
    const totalSentLen = h.mock.sent.reduce((sum, m) => sum + m.text.length, 0);
    expect(totalSentLen).toBeGreaterThan(4075);

    const waiter = h.orch.approvalBroker.waitDecisionWithScope(pending.approvalId, 5000);
    await h.channel.handleIncomingUpdate(
      callbackUpdate(OWNER_ID, `approve:${pending.approvalId}`, lastSent.messageId),
    );
    expect(await waiter).toEqual({ decision: "allow", scope: "once" });
    await sleep(60);

    const edits = h.mock.byMethod("editMessageText");
    expect(edits).toHaveLength(1);
    const editedText = String(edits[0]!.payload.text);
    expect(editedText.length).toBeLessThan(4096);
    expect(editedText).toEndWith("\n\n✅ Approved via Telegram");
    expect(editedText).toContain("…</code></pre>");
    expect(editedText.slice(0, editedText.indexOf("…</code></pre>"))).not.toMatch(/&(?:[A-Za-z0-9#]{0,8})$/);
    expect(edits[0]!.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(logs.some((m) => m.includes("editMessageText failed"))).toBe(false);
    // Every <pre> / <code> tag remains balanced after truncation.
    expect((editedText.match(/<pre>/g) ?? []).length).toBe((editedText.match(/<\/pre>/g) ?? []).length);
    expect((editedText.match(/<code>/g) ?? []).length).toBe((editedText.match(/<\/code>/g) ?? []).length);
  });

  test("approval prompt plain-text retry after 400 parse error also clears inline keyboard", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "echo hello",
    });
    expect(await h.channel.sendApprovalPrompt(pending)).toBe(true);
    const prompt = h.mock.sent.at(-1)!;
    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
      null,
    ]);

    const waiter = h.orch.approvalBroker.waitDecisionWithScope(pending.approvalId, 5000);
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `deny:${pending.approvalId}`, prompt.messageId));
    expect(await waiter).toEqual({ decision: "deny", scope: "once" });
    await sleep(60);

    const edits = h.mock.byMethod("editMessageText");
    expect(edits).toHaveLength(2);
    expect(edits[0]!.payload.parse_mode).toBe("HTML");
    expect(edits[0]!.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(edits[1]!.payload.parse_mode).toBeUndefined();
    expect(edits[1]!.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(edits[1]!.payload.text)).toContain("❌ Denied via Telegram");
    expect(String(edits[1]!.payload.text)).not.toContain("<pre>");
  });

  test("truncateHtml preserves entities, closes open tags, and never cuts mid-tag or surrogate pair", () => {
    expect(truncateHtml("short", 10)).toBe("short");
    expect(truncateHtml("anything", 0)).toBe("");

    // Cuts between entities and closes open <pre><code> tags.
    const entitiesHtml = `<pre><code>${"&lt;".repeat(10)}</code></pre>`;
    const clampedEntities = truncateHtml(entitiesHtml, 38);
    expect(clampedEntities.length).toBeLessThanOrEqual(38);
    expect(clampedEntities).toBe(`<pre><code>${"&lt;".repeat(3)}…</code></pre>`);

    // Never cuts mid-tag.
    const tagHtml = `hello <a href="https://example.com">link</a> world`;
    const clampedTag = truncateHtml(tagHtml, 20);
    expect(clampedTag.length).toBeLessThanOrEqual(20);
    expect(clampedTag).toBe("hello …");

    // Never splits a UTF-16 surrogate pair (😀 is 2 code units).
    const emojiHtml = "😀😀😀😀";
    const clampedEmoji = truncateHtml(emojiHtml, 6);
    expect(clampedEmoji.length).toBeLessThanOrEqual(6);
    expect(clampedEmoji).toBe("😀😀…");
  });

  test("dedupeApprovalPreview removes repeated title header and redundant command JSON fields", () => {
    const cmd = 'herald task create --project herald --title "Fix regex" --body "git push: false positive"';

    // Exact title + single CommandLine field duplicating title -> omitted.
    expect(
      dedupeApprovalPreview(cmd, `${cmd}\n${JSON.stringify({ CommandLine: cmd }, null, 2)}`),
    ).toBe("");

    // "Running: <cmd>" prefix also matches the command field.
    expect(
      dedupeApprovalPreview(`Running: ${cmd}`, `Running: ${cmd}\n${JSON.stringify({ command: cmd }, null, 2)}`),
    ).toBe("");

    // Distinct extra JSON keys (e.g. Cwd, toolSummary) are preserved without repeating CommandLine.
    expect(
      dedupeApprovalPreview(
        cmd,
        `${cmd}\n${JSON.stringify({ CommandLine: cmd, Cwd: "/work/repo", toolSummary: "Create task" }, null, 2)}`,
      ),
    ).toBe(JSON.stringify({ Cwd: "/work/repo", toolSummary: "Create task" }, null, 2));

    // Trailing paths line is preserved even when CommandLine is dropped.
    expect(
      dedupeApprovalPreview(
        "Running: cat /etc/hosts",
        `Running: cat /etc/hosts\n${JSON.stringify({ CommandLine: "cat /etc/hosts" }, null, 2)}\npaths: /etc/hosts`,
      ),
    ).toBe("paths: /etc/hosts");

    // Generic tool title with distinct CommandLine drops only the duplicate header line.
    expect(
      dedupeApprovalPreview(
        "run_command",
        `run_command\n${JSON.stringify({ CommandLine: "git push origin :old" }, null, 2)}`,
      ),
    ).toBe(JSON.stringify({ CommandLine: "git push origin :old" }, null, 2));

    // "(no input)" adds no info beyond the title.
    expect(dedupeApprovalPreview("run_command", "run_command\n(no input)")).toBe("");
    expect(dedupeApprovalPreview("run_command", "run_command\n(no input)\npaths: /etc/hosts")).toBe(
      "paths: /etc/hosts",
    );

    // Truncated single-key JSON repeating a long title is omitted.
    const longCmd = `herald task create --project herald --title "Long" --body "${"a".repeat(2100)}"`;
    const truncatedPreview = `${longCmd}\n{\n  "CommandLine": "${JSON.stringify(longCmd).slice(1, 200)}… [truncated]`;
    expect(dedupeApprovalPreview(longCmd, truncatedPreview)).toBe("");

    // Previews that do not start with the title are left untouched.
    expect(dedupeApprovalPreview("Run shell", "git push origin :old")).toBe("git push origin :old");
  });

  test("approval prompt renders the command once instead of repeating it three times", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal" });
    const cmd = 'herald task create --project herald --title "Fix regex" --body "Check git push: pattern"';

    const redundant = {
      approvalId: "a_dedupe1",
      taskId: null,
      title: cmd,
      kind: "tool" as const,
      preview: `${cmd}\n${JSON.stringify({ CommandLine: cmd }, null, 2)}`,
      reason: "Requires human approval",
      createdAt: 0,
    };
    expect(await h.channel.sendApprovalPrompt(redundant)).toBe(true);
    const firstCard = h.mock.sent[0]!.text;
    const escapedCmd = cmd.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    expect(firstCard.split(escapedCmd).length - 1).toBe(1);
    expect(firstCard).toContain(`Tool: ${escapedCmd}`);
    expect(firstCard).not.toContain("<pre><code>");

    const withMeta = {
      approvalId: "a_dedupe2",
      taskId: null,
      title: cmd,
      kind: "tool" as const,
      preview: `${cmd}\n${JSON.stringify({ CommandLine: cmd, Cwd: "/work/repo" }, null, 2)}\npaths: /work/repo`,
      reason: "Requires human approval",
      createdAt: 0,
    };
    expect(await h.channel.sendApprovalPrompt(withMeta)).toBe(true);
    const secondCard = h.mock.sent[1]!.text;
    expect(secondCard.split(escapedCmd).length - 1).toBe(1);
    expect(secondCard).toContain("/work/repo");
    expect(secondCard).toContain("paths: /work/repo");
    expect(secondCard).not.toContain("CommandLine");
  });
});
