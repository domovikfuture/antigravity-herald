// Offline tests for the Telegram channel: a mocked grammy API transport
// records every call; no network access happens anywhere in this file.

import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot, InputFile } from "grammy";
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
import {
  blockTask,
  completeTask,
  createTask,
  createWaveTasks,
  failTask,
  getApprovalRecord,
  getTask,
  getWaveSummary,
  insertTaskEvent,
  listTaskEvents,
  saveTaskDiffSnapshot,
  startTask,
} from "../src/kanban/state";
import type { TaskDiffSnapshot } from "../src/kanban/worktree";
import { HubOrchestrator, type HubDeps, type HubEvent } from "../src/hub/orchestrator";
import {
  TelegramChannel,
  dedupeApprovalPreview,
  formatProgressBar,
  formatProgressElapsed,
  extractExecutiveSummary,
  markdownToTelegramHtml,
  parseDiffStat,
  splitMessage,
  taskStatusIcon,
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
  beforeComplete?: (emitDelta: (text: string) => void, emitReset: (text: string) => void) => Promise<void>;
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
      await script.beforeComplete(
        (text) => {
          opts?.onEvent?.({ type: "text_delta", sessionId, text });
        },
        (text) => {
          opts?.onEvent?.({ type: "text_reset", sessionId, text });
        },
      );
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

interface SentDocument {
  chatId: number;
  filename: string | undefined;
  caption: string | undefined;
  content: string;
}

class TelegramMock {
  readonly calls: RecordedCall[] = [];
  readonly sent: SentMessage[] = [];
  readonly sentDocuments: SentDocument[] = [];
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
      if (method === "sendDocument") {
        const doc = record.document as InputFile | undefined;
        let content = "";
        if (doc instanceof InputFile) {
          const raw = (doc as unknown as { fileData?: unknown }).fileData;
          if (raw instanceof Uint8Array) content = Buffer.from(raw).toString("utf8");
          else if (typeof raw === "string") content = raw;
        }
        this.sentDocuments.push({
          chatId: Number(record.chat_id),
          filename: doc instanceof InputFile ? doc.filename : undefined,
          caption: typeof record.caption === "string" ? record.caption : undefined,
          content,
        });
        const messageId = this.nextMessageId++;
        return {
          ok: true,
          result: { message_id: messageId, chat: { id: Number(record.chat_id) }, date: 1700000000 },
        };
      }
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
  bot: Bot;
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
  progressThrottleMs?: number;
  typingIntervalMs?: number;
  now?: () => number;
  nowMs?: () => number;
  approvalTimeoutMs?: number;
  runUsage?: () => Promise<string>;
  runRetro?: (days: number) => Promise<string> | string;
  runDoctor?: (opts?: { force?: boolean }) => Promise<string> | string;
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
  getTaskDiff?: (task: import("../src/kanban/state").TaskRecord) => Promise<TaskDiffSnapshot>;
  checkUpdate?: import("../src/channels/telegram").TelegramChannelDeps["checkUpdate"];
  runUpdate?: import("../src/channels/telegram").TelegramChannelDeps["runUpdate"];
}

let activeDb: Database | null = null;
const tempHomes: string[] = [];

function makeHarness(scripts: TurnScript[] = [], options: HarnessOptions = {}): Harness {
  const db = openDatabase(":memory:");
  activeDb = db;
  const tempHome = mkdtempSync(join(tmpdir(), "herald-tg-test-"));
  tempHomes.push(tempHome);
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
    ...(options.runRetro !== undefined ? { runRetro: options.runRetro } : {}),
    ...(options.runDoctor !== undefined ? { runDoctor: options.runDoctor } : {}),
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
    inboxDir: join(tempHome, "inbox"),
    ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
    editThrottleMs: options.editThrottleMs,
    ...(options.progressThrottleMs !== undefined ? { progressThrottleMs: options.progressThrottleMs } : {}),
    ...(options.typingIntervalMs !== undefined ? { typingIntervalMs: options.typingIntervalMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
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
    ...(options.getTaskDiff !== undefined ? { getTaskDiff: options.getTaskDiff } : {}),
    ...(options.checkUpdate !== undefined ? { checkUpdate: options.checkUpdate } : {}),
    ...(options.runUpdate !== undefined ? { runUpdate: options.runUpdate } : {}),
  });
  return { db, bot, orch, runner, channel, mock, events, wakes };
}

afterEach(async () => {
  await sleep(30); // let enqueued queue items drain before the db closes
  if (activeDb !== null) {
    activeDb.close();
    activeDb = null;
  }
  for (const dir of tempHomes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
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

  test("sendNotice of fenced text renders balanced HTML <pre><code> blocks under the hard limit", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const { text, codeBody } = makeFencedText();
    const ok = await h.channel.sendNotice(text);
    expect(ok).toBe(true);

    const payloads = h.mock.sendMessagePayloads();
    expect(payloads.length).toBeGreaterThan(1);
    for (const payload of payloads) {
      expect(payload.length).toBeLessThanOrEqual(4096);
      expect(countFenceLines(payload)).toBe(0);
      expect((payload.match(/<pre>/g) ?? []).length).toBe((payload.match(/<\/pre>/g) ?? []).length);
      expect((payload.match(/<code\b/g) ?? []).length).toBe((payload.match(/<\/code>/g) ?? []).length);
    }
    expect(payloads[0]).toContain("<b>Report</b>");
    const stripped = payloads.map((payload) => payload.replace(/<[^>]*>/g, "")).join("\n");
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
    expect(doneCard).toStartWith("✅ <b>Done (demo): Ship feature</b>");
    expect(doneCard).toContain("Implemented cleanly with tests.");
    expect(doneCard).not.toStartWith(`Task ${task.id}`);
    expect(doneCard).not.toStartWith(task.id);
    expect(doneCard).not.toContain(`Details: herald task show ${task.id}`);
    const doneSend = h.mock.byMethod("sendMessage")[0]!;
    const doneKb = (doneSend.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(doneKb.flat().map((b) => b.callback_data)).toEqual([
      `task_report:${task.id}`,
      `task_diff:${task.id}`,
      `task_timeline:${task.id}`,
    ]);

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
    expect(texts.some((t) => t.startsWith("❌ <b>Failed (demo): Fix billing</b>") && t.includes("Push rejected"))).toBe(true);
    expect(texts.some((t) => t === "🏁 Wave w2 finished: 1 done, 1 failed, 0 cancelled")).toBe(true);
    expect(texts.some((t) => t.startsWith("❓ <b>Blocked (demo): Fix billing</b>") && t.includes("Use staging key?"))).toBe(true);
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

  test("puts extended blocked/failed/done details into <blockquote expandable> with inline buttons instead of CLI hints while keeping full content in hub.db", async () => {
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
    expect(blockedMsg).toStartWith("❓ <b>Blocked (demo): Add OAuth</b>");
    expect(blockedMsg).toContain("Judge did not pass after 2 round(s).");
    expect(blockedMsg).toContain("<blockquote expandable>");
    expect(blockedMsg).toContain("</blockquote>");
    expect(blockedMsg).not.toContain(`Details: herald task show ${task.id}`);
    expect(blockedMsg.length).toBeLessThanOrEqual(4096);
    const blockedKb = (
      h.mock.byMethod("sendMessage")[0]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(blockedKb.flat().map((b) => b.callback_data)).toEqual([
      `task_report:${task.id}`,
      `task_diff:${task.id}`,
      `task_timeline:${task.id}`,
      `task_retry:${task.id}`,
    ]);

    // Full judge report remains untouched in hub.db.
    expect(getTask(h.db, task.id)?.resultSummary).toBe(fullJudgeBlock);
    const dbBlockedRow = h.db
      .query("SELECT content FROM messages WHERE task_id = ?")
      .get(task.id) as { content: string } | null;
    expect(dbBlockedRow?.content).toBe(fullJudgeBlock);

    // Long failed notice uses <blockquote expandable> + Retry button, full text kept in hub.db.
    const fullFailed = `Task ${task.id} failed: ${judgeIssues}`;
    h.orch.postSystemMessage(fullFailed);
    await pollUntil(() => h.mock.sent.length === 2);
    const failedMsg = h.mock.sent[1]!.text;
    expect(failedMsg).toStartWith("❌ <b>Failed (demo): Add OAuth</b>");
    expect(failedMsg).toContain("<blockquote expandable>");
    expect(failedMsg).not.toContain(`Details: herald task show ${task.id}`);
    const failedKb = (
      h.mock.byMethod("sendMessage")[1]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(failedKb.flat().map((b) => b.callback_data)).toContain(`task_retry:${task.id}`);
    const dbFailedRow = h.db
      .query("SELECT content FROM messages WHERE content = ?")
      .get(fullFailed) as { content: string } | null;
    expect(dbFailedRow?.content).toBe(fullFailed);

    // Long done notice uses <blockquote expandable> + Report/Diff/Timeline buttons (no Retry).
    const fullDone = `Task ${task.id} done (demo): Add OAuth · branch: herald/${task.id} (pushed)\n\n${judgeIssues}\n\nCommits:\n• deadbee feat: add oauth`;
    h.orch.postSystemMessage(fullDone);
    await pollUntil(() => h.mock.sent.length === 3);
    const doneMsg = h.mock.sent[2]!.text;
    expect(doneMsg).toStartWith("✅ <b>Done (demo): Add OAuth</b>");
    expect(doneMsg).toContain("<blockquote expandable>");
    expect(doneMsg).toContain("<code>deadbee</code>");
    expect(doneMsg).not.toContain(`Details: herald task show ${task.id}`);
    const doneKb = (
      h.mock.byMethod("sendMessage")[2]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(doneKb.flat().map((b) => b.callback_data)).toEqual([
      `task_report:${task.id}`,
      `task_diff:${task.id}`,
      `task_timeline:${task.id}`,
    ]);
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
      expect(compactCard.text).toStartWith("❓ <b>Blocked (demo): Migrate schema</b>");
      expect(compactCard.text).toContain("<blockquote expandable>");
      expect(compactCard.text).not.toContain(`Details: herald task show ${task.id}`);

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
    expect(kb[0]!.map((b) => b.text)).toEqual(["✅ Один раз", "🔁 На эту задачу"]);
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
    expect(last4[0]).toStartWith("✅ <b>Готово (demo): Fix auth</b>");
    expect(last4[0]).toContain("<blockquote expandable>");
    expect(last4[0]).not.toContain(`Подробнее: herald task show ${task.id}`);
    expect(last4[1]).toStartWith("❌ <b>Ошибка (demo): Fix auth</b>");
    expect(last4[1]).toContain("<blockquote expandable>");
    expect(last4[2]).toStartWith("❓ <b>Заблокирована (demo): Fix auth</b>");
    expect(last4[2]).toContain("<blockquote expandable>");
    expect(last4[3]).toBe("🏁 Волна w7 завершена: 3 готово, 1 ошибок, 0 отменено");

    const ruSendCalls = h.mock.byMethod("sendMessage").slice(-4);
    const ruDoneKb = (ruSendCalls[0]!.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard;
    expect(ruDoneKb.flat().map((b) => b.text)).toEqual(["📄 Полный отчёт", "📊 Diff / Файлы", "🕒 Таймлайн"]);
    const ruFailedKb = (ruSendCalls[1]!.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard;
    expect(ruFailedKb.flat().map((b) => b.text)).toEqual(["📄 Полный отчёт", "📊 Diff / Файлы", "🕒 Таймлайн", "🔁 Повторить"]);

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
    expect(h.mock.sent.at(-1)!.text).toStartWith("✅ <b>已完成 (demo): Ship i18n</b>");
    const zhDoneKb = (
      h.mock.byMethod("sendMessage").at(-1)!.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }
    ).inline_keyboard;
    expect(zhDoneKb.flat().map((b) => b.text)).toEqual(["📄 完整报告", "📊 变更 / 文件", "🕒 时间线"]);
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

  // --------------------------------- cross-channel approval_resolved sync

  test("external resolution (CLI/Web/timeout/cancel) removes Telegram inline keyboard and marks prompt resolved", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, approvalTimeoutMs: 60_000 });

    // 1. CLI approval clears buttons, appends "✅ Approved via CLI", and later Telegram click is a clean no-op.
    const pendingCli = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "git status",
    });
    await pollUntil(() => h.mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
    const cliPrompt = h.mock.sent.at(-1)!;
    const cliWaiter = h.orch.approvalBroker.waitDecisionWithScope(pendingCli.approvalId, 5000);

    expect(h.orch.resolveApproval(pendingCli.approvalId, true, "cli", "once")).toMatchObject({ ok: true });
    expect(await cliWaiter).toEqual({ decision: "allow", scope: "once" });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);

    const cliEdit = h.mock.byMethod("editMessageText")[0]!;
    expect(cliEdit.payload.message_id).toBe(cliPrompt.messageId);
    expect(cliEdit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(cliEdit.payload.text)).toContain("✅ Approved via CLI");

    // Stale Telegram click after external resolution must NOT re-edit the message.
    await h.channel.handleIncomingUpdate(
      callbackUpdate(OWNER_ID, `approve:${pendingCli.approvalId}`, cliPrompt.messageId),
    );
    await sleep(40);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(1);
    expect(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text).toBe("Already resolved elsewhere");

    // 2. Web denial clears buttons and appends "❌ Denied via Web".
    const pendingWeb = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "rm -rf /tmp/foo",
    });
    await pollUntil(() => h.mock.sent.length === 2);
    const webPrompt = h.mock.sent.at(-1)!;
    expect(h.orch.resolveApproval(pendingWeb.approvalId, false, "web", "once")).toMatchObject({ ok: true });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 2);
    const webEdit = h.mock.byMethod("editMessageText")[1]!;
    expect(webEdit.payload.message_id).toBe(webPrompt.messageId);
    expect(webEdit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(webEdit.payload.text)).toContain("❌ Denied via Web");

    // 3. Timeout clears buttons and appends "⏱ Timed out".
    const pendingTimeout = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "sleep 10",
    });
    await pollUntil(() => h.mock.sent.length === 3);
    const timeoutPrompt = h.mock.sent.at(-1)!;
    const timedOut = await h.orch.approvalBroker.waitDecisionWithScope(pendingTimeout.approvalId, 25);
    expect(timedOut).toEqual({ decision: "deny", scope: "once" });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 3);
    const timeoutEdit = h.mock.byMethod("editMessageText")[2]!;
    expect(timeoutEdit.payload.message_id).toBe(timeoutPrompt.messageId);
    expect(timeoutEdit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(timeoutEdit.payload.text)).toContain("⏱ Timed out");

    // 4. System cancel (abort/shutdown) clears buttons and appends "🚫 Cancelled".
    const abort = new AbortController();
    h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "echo cancelled",
      signal: abort.signal,
    });
    await pollUntil(() => h.mock.sent.length === 4);
    const cancelPrompt = h.mock.sent.at(-1)!;
    abort.abort();
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 4);
    const cancelEdit = h.mock.byMethod("editMessageText")[3]!;
    expect(cancelEdit.payload.message_id).toBe(cancelPrompt.messageId);
    expect(cancelEdit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(cancelEdit.payload.text)).toContain("🚫 Cancelled");
  });

  test("external resolution uses localized suffix and cleans up even if prompt sendMessage is still in flight", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, language: "ru", approvalTimeoutMs: 60_000 });
    const sendGate = h.mock.deferNext("sendMessage");

    const pending = h.orch.approvalBroker.register({
      taskId: null,
      title: "Run shell",
      kind: "tool",
      preview: "bun test",
      suggestedRule: { kind: "command_prefix", pattern: "^bun\\s+test(?:\\s|$)", label: "bun test" },
    });
    await sendGate.started;

    // Resolve via CLI BEFORE sendMessage has finished populating promptMessages.
    expect(h.orch.resolveApproval(pending.approvalId, true, "cli", "session")).toMatchObject({ ok: true });
    sendGate.release();

    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);
    const edit = h.mock.byMethod("editMessageText")[0]!;
    expect(edit.payload.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(edit.payload.text)).toContain("🔁 Разрешено на сессию через CLI");
  });

  test("external resolution of a Kanban dispatcher task approval clears Telegram inline buttons", async () => {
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
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [SECRET],
      runnerFactory: () => new FakeRunner([]),
      cwd: HUB_CWD,
      dispatcher,
    });
    const bot = new Bot(TOKEN, { botInfo: { ...BOT_INFO } });
    const mock = new TelegramMock();
    mock.install(bot);
    const channel = new TelegramChannel({
      bot,
      orchestrator: orch,
      db,
      secrets: [SECRET],
      allowedUserIds: [OWNER_ID],
      chatId: CHAT_ID,
      log: () => {},
    });

    try {
      const task = createTask(db, { title: "Kanban approval sync", projectSlug: "demo", workflow: "gated", body: "" });
      const pending = dispatcher.approvals.register({
        taskId: task.id,
        title: "git push",
        kind: "tool",
        preview: "git push origin feature",
      });
      await pollUntil(() => mock.sent.length === 1);
      const prompt = mock.sent[0]!;

      expect(orch.resolveApproval(pending.approvalId, true, "cli", "once")).toMatchObject({ ok: true });
      await pollUntil(() => mock.byMethod("editMessageText").length === 1);
      const edit = mock.byMethod("editMessageText")[0]!;
      expect(edit.payload.message_id).toBe(prompt.messageId);
      expect(edit.payload.reply_markup).toEqual({ inline_keyboard: [] });
      expect(String(edit.payload.text)).toContain("✅ Approved via CLI");
    } finally {
      await channel.stop();
      await orch.stop();
    }
  });

  // -------------------------------- mid-turn retry reset & preview recovery

  test("streaming preview with unclosed markdown recovers from 400 parse errors and updates on mid-turn reset + final", async () => {
    const h = makeHarness(
      [
        {
          deltas: ["Draft:\n2. **`t_abc123 <unclosed"],
          beforeComplete: async (emitDelta, emitReset) => {
            // Wait until the aborted partial preview has been sent (after 400 plain-text fallback).
            await pollUntil(() => h.mock.sent.length === 1);
            // Mid-turn retry resets the buffer and streams the clean retried answer.
            emitReset("");
            emitDelta("Confirmed! Clean retried answer with <tag> & `code`.");
            await pollUntil(() => h.mock.byMethod("editMessageText").length >= 2);
          },
          text: "Confirmed! Clean retried answer with <tag> & `code`.",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 15 },
    );

    // Simulate HTTP 400 parse errors on both initial preview send and retried edit.
    h.mock.scriptNext("sendMessage", [
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Can't find end of entity" },
      null,
    ]);
    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" },
      null,
    ]);

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "run wave"));
    await h.orch.idle();
    await sleep(60);

    // Initial preview fell back to plain text (no parse_mode, decoded entities).
    const sends = h.mock.byMethod("sendMessage");
    expect(sends).toHaveLength(2);
    expect(sends[0]!.payload.parse_mode).toBe("HTML");
    expect(sends[1]!.payload.parse_mode).toBeUndefined();
    expect(sends[1]!.payload.text).toBe("Draft:\n2. **`t_abc123 <unclosed");

    // Retried edit also fell back to plain text and cleanly replaced the aborted preview.
    const edits = h.mock.byMethod("editMessageText");
    expect(edits.length).toBeGreaterThanOrEqual(2);
    expect(edits[0]!.payload.parse_mode).toBe("HTML");
    expect(edits[0]!.payload.text).toBe("Confirmed! Clean retried answer with &lt;tag&gt; &amp; <code>code</code>.");
    expect(edits[1]!.payload.parse_mode).toBeUndefined();
    expect(edits[1]!.payload.message_id).toBe(h.mock.sent[0]!.messageId);
    expect(edits[1]!.payload.text).toBe("Confirmed! Clean retried answer with <tag> & code.");
    expect(String(edits[1]!.payload.text)).not.toContain("t_abc123");
  });

  test("mid-turn turn_text_reset before preview throttle fires suppresses aborted partial draft completely", async () => {
    const h = makeHarness(
      [
        {
          deltas: ["2. **`t_aborted_never_sent"],
          beforeComplete: async (emitDelta, emitReset) => {
            // Reset arrives before editThrottleMs (80ms) fires.
            await sleep(15);
            emitReset("");
            emitDelta("Clean retried final.");
          },
          text: "Clean retried final.",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 80 },
    );

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "fast retry"));
    await h.orch.idle();
    await sleep(120);

    const allTexts = [
      ...h.mock.sendMessagePayloads(),
      ...h.mock.byMethod("editMessageText").map((c) => String(c.payload.text)),
    ];
    expect(allTexts.some((t) => t.includes("t_aborted_never_sent"))).toBe(false);
    expect(allTexts.some((t) => t.includes("Clean retried final."))).toBe(true);
  });

  test("turn_completed falls back to a fresh sendMessage when editing the stuck preview fails for a non-noop reason", async () => {
    const h = makeHarness(
      [
        {
          deltas: ["2. **`t_stuck_partial"],
          beforeComplete: async () => {
            await pollUntil(() => h.mock.sent.length === 1);
          },
          text: "Confirmed! Full final reply.",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 15 },
    );

    // Both HTML edit and plain-text retry fail (e.g. preview message deleted/uneditable).
    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: message to edit not found" },
      { ok: false, error_code: 400, description: "Bad Request: message to edit not found" },
    ]);

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "deliver final"));
    await h.orch.idle();
    await sleep(60);

    // Preview send + fresh final sendMessage fallback so user always sees the final answer.
    expect(h.mock.sent).toHaveLength(2);
    expect(h.mock.sent[0]!.text).toBe("2. **`t_stuck_partial");
    expect(h.mock.sent[1]!.text).toBe("Confirmed! Full final reply.");
  });

  test("plain-text edit retry hitting 'message is not modified' is treated as noop without duplicate send", async () => {
    const logs: string[] = [];
    const h = makeHarness(
      [
        {
          deltas: ["partial draft"],
          beforeComplete: async () => {
            await pollUntil(() => h.mock.sent.length === 1);
          },
          text: "final text",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 15, log: (m) => logs.push(m) },
    );

    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
      { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
    ]);

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "noop check"));
    await h.orch.idle();
    await sleep(60);

    expect(h.mock.sent).toHaveLength(1);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(2);
    expect(logs.some((m) => m.includes("editMessageText failed"))).toBe(false);
  });

  test("entity-heavy streaming preview is clamped under Telegram's 4096-char hard limit", async () => {
    const entityHeavy = "<&>".repeat(1500);
    const h = makeHarness(
      [
        {
          deltas: [entityHeavy],
          beforeComplete: async () => {
            await pollUntil(() => h.mock.sent.length === 1);
          },
          text: "done",
        },
      ],
      { chatId: CHAT_ID, editThrottleMs: 15 },
    );

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "entities"));
    await h.orch.idle();
    await sleep(60);

    expect(h.mock.sent).toHaveLength(1);
    expect(h.mock.sent[0]!.text.length).toBeLessThanOrEqual(4096);
    const edits = h.mock.byMethod("editMessageText");
    expect(edits.at(-1)?.payload.text).toBe("done");
  });

  test("delivers role:'system' approval timeout notice cleanly when hub turn ends empty", async () => {
    const h = makeHarness(
      [
        {
          permission: { title: "Run deploy", preview: "deploy.sh prod" },
          text: "",
        },
      ],
      { chatId: CHAT_ID, approvalTimeoutMs: 30 },
    );
    await h.orch.handleUserMessage("telegram", "deploy now");
    await h.orch.idle();
    await pollUntil(
      () => h.mock.sendMessagePayloads().some((text) => text.includes("Approval timed out")),
      2000,
    );
    const payloads = h.mock.sendMessagePayloads().join("\n");
    expect(payloads).toContain("Approval timed out");
    expect(payloads).toContain("deploy.sh prod");
  });

  test("renders supervisorReason prominently before preview, uses Approve for this task for taskId !== null, and hides Always for sessionOnly rules", async () => {
    const h = makeHarness([{ text: "done" }], { chatId: CHAT_ID, approvalTimeoutMs: 60_000, language: "en" });
    const task = createTask(h.db, { title: "Check prod", projectSlug: "demo", workflow: "single-pass", body: "" });
    const pending = h.orch.approvalBroker.register({
      taskId: task.id,
      title: "run_shell_command",
      kind: "tool",
      preview: "# boilerplate comment\n\nSSH=(ssh -i ~/.ssh/id_ed25519 root@192.0.2.10)\n\"${SSH[@]}\" \"docker ps\"",
      reason: "Escalated by hub (Connects to prod server via SSH) · Remote/network command (ssh) requires supervisor review",
      supervisorReason: "Connects to prod server via SSH",
      suggestedRule: {
        kind: "command_prefix",
        pattern: "^ssh.*root@192\\.0\\.2\\.10(?:\\s|$)",
        label: "ssh root@192.0.2.10",
        sessionOnly: true,
      },
    });
    const sent = await h.channel.sendApprovalPrompt(pending);
    expect(sent).toBe(true);
    const call = h.mock.byMethod("sendMessage").at(-1)!;
    const text = String(call.payload.text);

    // Supervisor reason appears prominently at the top BEFORE Scope, Tool, and preview.
    const supIdx = text.indexOf("<b>🤖 Supervisor:</b> Connects to prod server via SSH");
    const scopeIdx = text.indexOf(`Scope: task ${task.id}`);
    const preIdx = text.indexOf("<pre><code>");
    expect(supIdx).toBeGreaterThan(-1);
    expect(supIdx).toBeLessThan(scopeIdx);
    expect(supIdx).toBeLessThan(preIdx);
    // Redundant `Escalated by hub (...)` prefix is stripped from Reason line.
    expect(text).toContain("Reason: Remote/network command (ssh) requires supervisor review");
    expect(text).not.toContain("Escalated by hub (");
    // Leading comment/blank lines trimmed from preview without hiding executable commands.
    expect(text).not.toContain("# boilerplate comment");
    expect(text).toContain("SSH=(ssh -i ~/.ssh/id_ed25519 root@192.0.2.10)");

    // Keyboard shows Approve for this task on approve_session and omits Always for sessionOnly rule.
    const keyboard = (
      call.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
    ).inline_keyboard;
    expect(keyboard).toHaveLength(2);
    expect(keyboard[0]!).toEqual([
      { text: "✅ Once", callback_data: `approve_once:${pending.approvalId}` },
      { text: "🔁 Approve for this task", callback_data: `approve_session:${pending.approvalId}` },
    ]);
    expect(keyboard[1]!).toEqual([
      { text: "❌ Deny", callback_data: `deny:${pending.approvalId}` },
    ]);

    const waiter = h.orch.approvalBroker.waitDecisionWithScope(pending.approvalId, 5000);
    await h.channel.handleIncomingUpdate(
      callbackUpdate(OWNER_ID, `approve_session:${pending.approvalId}`, 1),
    );
    expect(await waiter).toEqual({ decision: "allow", scope: "session" });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);
    expect(String(h.mock.byMethod("editMessageText")[0]!.payload.text)).toContain(
      "🔁 Approved for this task via Telegram",
    );
    expect(String(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text)).toBe(
      "🔁 Approved for this task",
    );

    // Russian i18n renders localized supervisor label & task-scoped button.
    h.channel.updateLanguage("ru");
    const pendingRu = h.orch.approvalBroker.register({
      taskId: task.id,
      title: "run_shell_command",
      kind: "tool",
      preview: "psql -h db.internal -c 'SELECT 1'",
      supervisorReason: "Запрос к прод-БД",
      suggestedRule: { kind: "command_prefix", pattern: "^psql", label: "psql -h db.internal", sessionOnly: true },
    });
    expect(await h.channel.sendApprovalPrompt(pendingRu)).toBe(true);
    const ruCall = h.mock.byMethod("sendMessage").at(-1)!;
    expect(String(ruCall.payload.text)).toContain("<b>🤖 Супервайзер:</b> Запрос к прод-БД");
    const ruKb = (
      ruCall.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
    ).inline_keyboard;
    expect(ruKb[0]![1]!.text).toBe("🔁 На эту задачу");
  });

  // ------------------------------------- live editable progress status cards

  test("progress formatting helpers render elapsed times, progress bars, and task status icons", () => {
    expect(formatProgressElapsed(-5)).toBe("0s");
    expect(formatProgressElapsed(0)).toBe("0s");
    expect(formatProgressElapsed(45)).toBe("45s");
    expect(formatProgressElapsed(60)).toBe("1m");
    expect(formatProgressElapsed(135)).toBe("2m 15s");
    expect(formatProgressElapsed(3600)).toBe("1h");
    expect(formatProgressElapsed(4325)).toBe("1h 12m");

    expect(formatProgressBar(0, 4)).toBe("░░░░░░░░");
    expect(formatProgressBar(1, 4)).toBe("▓▓░░░░░░");
    expect(formatProgressBar(2, 4)).toBe("▓▓▓▓░░░░");
    expect(formatProgressBar(4, 4)).toBe("▓▓▓▓▓▓▓▓");
    expect(formatProgressBar(0, 0)).toBe("░░░░░░░░");

    expect(taskStatusIcon("done")).toBe("✅");
    expect(taskStatusIcon("in_progress")).toBe("⏳");
    expect(taskStatusIcon("waiting_approval")).toBe("⏸");
    expect(taskStatusIcon("ready")).toBe("⏸");
    expect(taskStatusIcon("todo")).toBe("⏸");
    expect(taskStatusIcon("blocked")).toBe("🚧");
    expect(taskStatusIcon("failed")).toBe("❌");
    expect(taskStatusIcon("cancelled")).toBe("🚫");
  });

  test("standalone task live progress card reuses one editable message, redacts secrets, and clears tracker on completion", async () => {
    let clockSec = 1_700_000_000;
    let clockMs = clockSec * 1000;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      progressThrottleMs: 30_000,
      now: () => clockSec,
      nowMs: () => clockMs,
    });

    const task = createTask(
      h.db,
      { title: `Ship auth ${SECRET}`, projectSlug: "demo", workflow: "gated", body: "" },
      clockSec,
    );
    const started = startTask(h.db, task.id, undefined, clockSec);
    h.channel.onTaskStarted(started);
    await pollUntil(() => h.mock.sent.length === 1);

    const cardMsgId = h.mock.sent[0]!.messageId;
    expect(h.mock.sent[0]!.text).toContain("⏳ <b>Running</b> (demo)");
    expect(h.mock.sent[0]!.text).toContain(`<code>${task.id}</code>`);
    expect(h.mock.sent[0]!.text).toContain("Ship auth [REDACTED]");
    expect(h.mock.sent[0]!.text).not.toContain(SECRET);

    // Phase transition: worktree -> worker edits immediately on the SAME message.
    clockSec += 15;
    clockMs = clockSec * 1000;
    h.channel.onTaskActivity({
      taskId: task.id,
      phase: "worktree",
      kind: "stage",
      summary: "Preparing worktree",
      timestamp: clockSec,
    });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);
    expect(h.mock.sent).toHaveLength(1);
    const edit1 = h.mock.byMethod("editMessageText")[0]!;
    expect(edit1.payload.message_id).toBe(cardMsgId);
    expect(String(edit1.payload.text)).toContain("Phase: <code>worktree</code>");
    expect(String(edit1.payload.text)).toContain("Elapsed: 15s");

    // Transition to worker with a tool_call containing a secret.
    clockSec += 60;
    clockMs = clockSec * 1000;
    h.channel.onTaskActivity({
      taskId: task.id,
      phase: "worker",
      kind: "tool_call",
      summary: `edit_file src/auth.ts TOKEN=${SECRET}`,
      timestamp: clockSec,
    });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 2);
    const edit2 = String(h.mock.byMethod("editMessageText")[1]!.payload.text);
    expect(edit2).toContain("Phase: <code>worker</code> · Elapsed: 1m 15s");
    expect(edit2).toContain("Last tool: <code>edit_file src/auth.ts TOKEN=[REDACTED]</code>");
    expect(edit2).not.toContain(SECRET);

    // Phase transition worker -> judge clears stale worker tool summary and edits immediately.
    clockSec += 30;
    clockMs = clockSec * 1000;
    h.channel.onTaskActivity({
      taskId: task.id,
      phase: "judge",
      kind: "stage",
      summary: "Running judge (round 1/2)",
      timestamp: clockSec,
    });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 3);
    const edit3 = String(h.mock.byMethod("editMessageText")[2]!.payload.text);
    expect(edit3).toContain("Phase: <code>judge</code> · Elapsed: 1m 45s");
    expect(edit3).not.toContain("Last tool:");

    // Complete task -> ONE final clean edit and tracker cleared.
    clockSec += 45;
    clockMs = clockSec * 1000;
    const doneTask = completeTask(h.db, task.id, "All tests green", clockSec);
    h.channel.onTaskFinished(doneTask, "done");
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 4);
    const finalEdit = String(h.mock.byMethod("editMessageText")[3]!.payload.text);
    expect(finalEdit).toContain("✅ <b>Done</b> (demo)");
    expect(finalEdit).toContain(`<code>${task.id}</code>`);
    expect(finalEdit).toContain("Elapsed: 2m 30s");

    // Subsequent duplicate finish call is a clean no-op.
    h.channel.onTaskFinished(doneTask, "done");
    await sleep(30);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(4);
    expect(h.mock.sent).toHaveLength(1);

    // Next standalone task gets a brand-new card (new message_id).
    const task2 = createTask(h.db, { title: "Second task", projectSlug: "demo", workflow: "single-pass", body: "" }, clockSec);
    const started2 = startTask(h.db, task2.id, undefined, clockSec);
    h.channel.onTaskStarted(started2);
    await pollUntil(() => h.mock.sent.length === 2);
    expect(h.mock.sent[1]!.messageId).not.toBe(cardMsgId);
    expect(h.mock.sent[1]!.text).toContain("Second task");
  });

  test("throttles steady-state task_activity ticks and edits immediately on phase/state transitions", async () => {
    let clockSec = 1_700_000_000;
    let clockMs = clockSec * 1000;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      progressThrottleMs: 50,
      now: () => clockSec,
      nowMs: () => clockMs,
    });

    const task = createTask(h.db, { title: "Throttle check", projectSlug: "demo", workflow: "gated", body: "" }, clockSec);
    const started = startTask(h.db, task.id, undefined, clockSec);
    h.channel.onTaskStarted(started);
    await pollUntil(() => h.mock.sent.length === 1);

    // Phase change to worker triggers immediate edit #1.
    clockSec += 2;
    clockMs += 2_000;
    h.channel.onTaskActivity({
      taskId: task.id,
      phase: "worker",
      kind: "stage",
      summary: "Running worker",
      timestamp: clockSec,
    });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);

    // Burst of 5 tool_call ticks inside the throttle window must NOT fire immediately;
    // they collapse into ONE trailing edit showing the latest tool.
    for (let i = 1; i <= 5; i++) {
      clockMs += 5; // stays well within progressThrottleMs (50 ms)
      h.channel.onTaskActivity({
        taskId: task.id,
        phase: "worker",
        kind: "tool_call",
        summary: `tool_${i}`,
        timestamp: clockSec,
      });
    }
    await sleep(15);
    expect(h.mock.byMethod("editMessageText")).toHaveLength(1);

    // After the trailing throttle window expires, exactly ONE coalesced edit fires with tool_5.
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 2, 1000);
    expect(String(h.mock.byMethod("editMessageText")[1]!.payload.text)).toContain("tool_5");
    expect(String(h.mock.byMethod("editMessageText")[1]!.payload.text)).not.toContain("tool_1");

    // State transition: approval_needed -> immediate edit showing waiting_approval (without waiting 50ms).
    const pending = h.orch.approvalBroker.register({
      taskId: task.id,
      title: "git push",
      kind: "tool",
      preview: "git push origin feature",
    });
    await pollUntil(() =>
      h.mock.byMethod("editMessageText").some((c) => String(c.payload.text).includes("Waiting approval")),
    );
    const waitingEdit = h.mock
      .byMethod("editMessageText")
      .find((c) => String(c.payload.text).includes("Waiting approval"))!;
    expect(waitingEdit.payload.message_id).toBe(h.mock.sent[0]!.messageId);
    expect(String(waitingEdit.payload.text)).toContain("⏸ <b>Waiting approval</b>");

    // State transition: approval_resolved -> immediate edit returning to Running.
    h.orch.resolveApproval(pending.approvalId, true, "cli", "once");
    await pollUntil(() => {
      const progressEdits = h.mock
        .byMethod("editMessageText")
        .filter((c) => c.payload.message_id === h.mock.sent[0]!.messageId);
      return progressEdits.length >= 4;
    });
    const progressEditsAfterApprove = h.mock
      .byMethod("editMessageText")
      .filter((c) => c.payload.message_id === h.mock.sent[0]!.messageId);
    expect(String(progressEditsAfterApprove.at(-1)!.payload.text)).toContain("⏳ <b>Running</b>");

    // State transition: blocked -> immediate edit showing Blocked (🚧).
    const blockedTask = blockTask(h.db, task.id, "Need API key", "s_1", clockSec + 10);
    h.channel.onTaskFinished(blockedTask, "blocked");
    await pollUntil(() => {
      const progressEdits = h.mock
        .byMethod("editMessageText")
        .filter((c) => c.payload.message_id === h.mock.sent[0]!.messageId);
      return progressEdits.some((c) => String(c.payload.text).includes("🚧 <b>Blocked</b>"));
    });

    await h.channel.stop();
  });

  test("wave live progress card tracks [done/total], per-task icons, active task phase/tool/elapsed, and finalizes cleanly", async () => {
    let clockSec = 1_700_000_000;
    let clockMs = clockSec * 1000;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      progressThrottleMs: 30_000,
      now: () => clockSec,
      nowMs: () => clockMs,
    });

    const waveTasks = createWaveTasks(
      h.db,
      "w_progress",
      [
        { key: "a", title: "Setup schema", projectSlug: "demo", workflow: "single-pass" },
        { key: "b", title: "Build API", projectSlug: "demo", workflow: "gated", dependsOn: ["a"] },
        { key: "c", title: "Write docs", projectSlug: "demo", workflow: "single-pass" },
        { key: "d", title: "Deploy staging", projectSlug: "demo", workflow: "single-pass" },
      ],
      clockSec,
    );
    const [tA, tB, tC, tD] = waveTasks as [
      (typeof waveTasks)[0],
      (typeof waveTasks)[0],
      (typeof waveTasks)[0],
      (typeof waveTasks)[0],
    ];

    // Task A starts -> posts ONE wave card.
    const startedA = startTask(h.db, tA.id, undefined, clockSec);
    h.channel.onTaskStarted(startedA);
    await pollUntil(() => h.mock.sent.length === 1);
    const waveMsgId = h.mock.sent[0]!.messageId;
    expect(h.mock.sent[0]!.text).toContain("⏳ <b>Wave w_progress</b> [0/4] ░░░░░░░░");
    expect(h.mock.sent[0]!.text).toContain(`⏳ <code>${tA.id}</code> Setup schema`);
    expect(h.mock.sent[0]!.text).toContain(`⏸ <code>${tB.id}</code> Build API`);

    // Task A finishes, Task B starts, Task C blocks, Task D fails -> all edit the SAME wave message.
    clockSec += 60;
    clockMs = clockSec * 1000;
    const doneA = completeTask(h.db, tA.id, "Schema ready", clockSec);
    h.channel.onTaskFinished(doneA, "done");
    const startedB = startTask(h.db, tB.id, undefined, clockSec);
    h.channel.onTaskStarted(startedB);
    blockTask(h.db, tC.id, "Need copy", "s_c", clockSec);
    failTask(h.db, tD.id, "Deploy error", clockSec);

    clockSec += 125;
    clockMs = clockSec * 1000;
    h.channel.onTaskActivity({
      taskId: tB.id,
      phase: "worker",
      kind: "tool_call",
      summary: "edit_file src/api.ts",
      timestamp: clockSec,
    });
    await pollUntil(() =>
      h.mock.byMethod("editMessageText").some((c) => String(c.payload.text).includes("edit_file src/api.ts")),
    );

    // Still ONLY ONE sent message for the entire wave!
    expect(h.mock.sent).toHaveLength(1);
    const activeWaveText = String(h.mock.byMethod("editMessageText").at(-1)!.payload.text);
    expect(h.mock.byMethod("editMessageText").at(-1)!.payload.message_id).toBe(waveMsgId);
    expect(activeWaveText).toContain("⏳ <b>Wave w_progress</b> [1/4] ▓▓░░░░░░");
    expect(activeWaveText).toContain(`✅ <code>${tA.id}</code> Setup schema`);
    expect(activeWaveText).toContain(`⏳ <code>${tB.id}</code> Build API · <code>worker</code> · 2m 5s`);
    expect(activeWaveText).toContain("🔧 <code>edit_file src/api.ts</code>");
    expect(activeWaveText).toContain(`🚧 <code>${tC.id}</code> Write docs`);
    expect(activeWaveText).toContain(`❌ <code>${tD.id}</code> Deploy staging`);

    // Finish remaining wave tasks and finalize wave.
    clockSec += 60;
    clockMs = clockSec * 1000;
    completeTask(h.db, tB.id, "API done", clockSec);
    failTask(h.db, tC.id, "Skipped", clockSec);
    const summary = getWaveSummary(h.db, "w_progress");
    expect(summary.finished).toBe(true);
    h.channel.onWaveFinished(summary);
    await pollUntil(() =>
      h.mock.byMethod("editMessageText").some((c) => String(c.payload.text).includes("🏁 <b>Wave w_progress</b>")),
    );

    const finalWaveText = String(h.mock.byMethod("editMessageText").at(-1)!.payload.text);
    expect(finalWaveText).toContain("🏁 <b>Wave w_progress</b> [2/4] ▓▓▓▓░░░░ · Finished");
    expect(finalWaveText).toContain("Wave w_progress finished: 2 done, 2 failed, 0 cancelled");
    expect(finalWaveText).toContain("Elapsed: 4m 5s");

    // Next wave gets a fresh card (new message_id).
    const nextWaveTasks = createWaveTasks(
      h.db,
      "w_next",
      [{ key: "x", title: "Fresh wave task", projectSlug: "demo", workflow: "single-pass" }],
      clockSec,
    );
    const startedX = startTask(h.db, nextWaveTasks[0]!.id, undefined, clockSec);
    h.channel.onTaskStarted(startedX);
    await pollUntil(() => h.mock.sent.length === 2);
    expect(h.mock.sent[1]!.messageId).not.toBe(waveMsgId);
    expect(h.mock.sent[1]!.text).toContain("Wave w_next");
  });

  test("tolerates Telegram 400 'message is not modified' cleanly on live progress edits without error logs", async () => {
    const logs: string[] = [];
    let clockSec = 1_700_000_000;
    let clockMs = clockSec * 1000;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      progressThrottleMs: 30_000,
      now: () => clockSec,
      nowMs: () => clockMs,
      log: (m) => logs.push(m),
    });

    const task = createTask(h.db, { title: "Not modified test", projectSlug: "demo", workflow: "single-pass", body: "" }, clockSec);
    const started = startTask(h.db, task.id, undefined, clockSec);
    h.channel.onTaskStarted(started);
    await pollUntil(() => h.mock.sent.length === 1);

    // Force Telegram API to reply 400 "message is not modified" on the next edit.
    h.mock.scriptNext("editMessageText", [
      { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
      null,
    ]);

    clockSec += 10;
    clockMs = clockSec * 1000;
    h.channel.onTaskActivity({
      taskId: task.id,
      phase: "worker",
      kind: "stage",
      summary: "Running worker",
      timestamp: clockSec,
    });
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 1);
    await sleep(30);

    // No plain-text retry, no failure log, no duplicate message.
    expect(h.mock.byMethod("editMessageText")).toHaveLength(1);
    expect(h.mock.sent).toHaveLength(1);
    expect(logs.some((line) => line.includes("editMessageText failed"))).toBe(false);

    // Subsequent finalization edit still succeeds on the same message.
    clockSec += 20;
    clockMs = clockSec * 1000;
    const done = completeTask(h.db, task.id, "Done", clockSec);
    h.channel.onTaskFinished(done, "done");
    await pollUntil(() => h.mock.byMethod("editMessageText").length === 2);
    expect(String(h.mock.byMethod("editMessageText")[1]!.payload.text)).toContain("✅ <b>Done</b>");
  });

  test("quiet verbosity suppresses live progress cards completely and non-English locales localize labels", async () => {
    let clockSec = 1_700_000_000;
    const quiet = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "quiet",
      now: () => clockSec,
    });
    const qTask = createTask(quiet.db, { title: "Quiet task", projectSlug: "demo", workflow: "single-pass", body: "" }, clockSec);
    const qStarted = startTask(quiet.db, qTask.id, undefined, clockSec);
    quiet.channel.onTaskStarted(qStarted);
    quiet.channel.onTaskActivity({
      taskId: qTask.id,
      phase: "worker",
      kind: "tool_call",
      summary: "read_file README.md",
      timestamp: clockSec,
    });
    const qDone = completeTask(quiet.db, qTask.id, "Done", clockSec + 5);
    quiet.channel.onTaskFinished(qDone, "done");
    await sleep(40);
    expect(quiet.mock.calls).toHaveLength(0);
    await quiet.channel.stop();
    quiet.db.close();
    activeDb = null;

    // Russian locale renders localized labels on live progress card.
    const ru = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      language: "ru",
      progressThrottleMs: 30_000,
      now: () => clockSec,
    });
    const ruTask = createTask(ru.db, { title: "Локализация", projectSlug: "demo", workflow: "gated", body: "" }, clockSec);
    const ruStarted = startTask(ru.db, ruTask.id, undefined, clockSec);
    ru.channel.onTaskStarted(ruStarted);
    await pollUntil(() => ru.mock.sent.length === 1);
    expect(ru.mock.sent[0]!.text).toContain("⏳ <b>В работе</b> (demo)");

    clockSec += 65;
    ru.channel.onTaskActivity({
      taskId: ruTask.id,
      phase: "worker",
      kind: "tool_call",
      summary: "bun test",
      timestamp: clockSec,
    });
    await pollUntil(() => ru.mock.byMethod("editMessageText").length === 1);
    const ruEdit = String(ru.mock.byMethod("editMessageText")[0]!.payload.text);
    expect(ruEdit).toContain("Этап: <code>worker</code> · Время: 1m 5s");
    expect(ruEdit).toContain("Инструмент: <code>bun test</code>");

    const ruDone = completeTask(ru.db, ruTask.id, "Готово", clockSec + 10);
    ru.channel.onTaskFinished(ruDone, "done");
    await pollUntil(() => ru.mock.byMethod("editMessageText").length === 2);
    expect(String(ru.mock.byMethod("editMessageText")[1]!.payload.text)).toContain("✅ <b>Готово</b> (demo)");
    await ru.channel.stop();
  });

  test("task_activity forwarded from KanbanDispatcher via HubOrchestrator updates and finalizes the live progress card", async () => {
    const { KanbanDispatcher } = await import("../src/kanban/dispatcher");
    const db = openDatabase(":memory:");
    activeDb = db;
    const config = makeConfig();
    let clockSec = 1_700_000_000;
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [SECRET],
      pipeline: async () => {},
      now: () => clockSec,
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [SECRET],
      runnerFactory: () => new FakeRunner([]),
      cwd: HUB_CWD,
      dispatcher,
    });
    const bot = new Bot(TOKEN, { botInfo: { ...BOT_INFO } });
    const mock = new TelegramMock();
    mock.install(bot);
    const channel = new TelegramChannel({
      bot,
      orchestrator: orch,
      db,
      secrets: [SECRET],
      allowedUserIds: [OWNER_ID],
      chatId: CHAT_ID,
      verbosity: "normal",
      progressThrottleMs: 30_000,
      now: () => clockSec,
      log: () => {},
    });

    try {
      const task = createTask(db, { title: "Dispatcher stream", projectSlug: "demo", workflow: "single-pass", body: "" }, clockSec);
      const started = startTask(db, task.id, undefined, clockSec);
      channel.onTaskStarted(started);
      await pollUntil(() => mock.sent.length === 1);

      clockSec += 20;
      dispatcher.recordActivity({
        taskId: task.id,
        phase: "worker",
        kind: "tool_call",
        summary: "read_file src/daemon.ts",
        timestamp: clockSec,
      });
      await pollUntil(() => mock.byMethod("editMessageText").length === 1);
      const activeEdit = String(mock.byMethod("editMessageText")[0]!.payload.text);
      expect(activeEdit).toContain("Dispatcher stream");
      expect(activeEdit).toContain("Phase: <code>worker</code>");
      expect(activeEdit).toContain("read_file src/daemon.ts");

      clockSec += 40;
      completeTask(db, task.id, "Done", clockSec);
      dispatcher.recordActivity({
        taskId: task.id,
        phase: "done",
        kind: "stage",
        summary: "Task done",
        timestamp: clockSec,
      });
      await pollUntil(() => mock.byMethod("editMessageText").length === 2);
      expect(String(mock.byMethod("editMessageText")[1]!.payload.text)).toContain("✅ <b>Done</b>");
      expect(mock.sent).toHaveLength(1);
    } finally {
      await channel.stop();
      await orch.stop();
    }
  });

  test("large waves (> 12 tasks) collapse to a compact icon strip plus active tasks under Telegram hard limit", async () => {
    const clockSec = 1_700_000_000;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      now: () => clockSec,
    });
    const specs = Array.from({ length: 15 }, (_, idx) => ({
      key: `k${idx}`,
      title: `Task number ${idx + 1}`,
      projectSlug: "demo",
      workflow: "single-pass" as const,
    }));
    const tasks = createWaveTasks(h.db, "w_large", specs, clockSec);
    completeTask(h.db, tasks[0]!.id, "ok", clockSec);
    const active = startTask(h.db, tasks[1]!.id, undefined, clockSec);
    h.channel.onTaskStarted(active);
    await pollUntil(() => h.mock.sent.length === 1);

    const card = h.mock.sent[0]!.text;
    expect(card.length).toBeLessThanOrEqual(4096);
    expect(card).toContain("⏳ <b>Wave w_large</b> [1/15]");
    const stripLine = card.split("\n")[1]!;
    expect([...stripLine].filter((c) => c === "✅")).toHaveLength(1);
    expect([...stripLine].filter((c) => c === "⏳")).toHaveLength(1);
    expect([...stripLine].filter((c) => c === "⏸")).toHaveLength(13);
    expect(card).toContain(`⏳ <code>${active.id}</code> Task number 2`);
    const inactiveNonShown = tasks.find((t) => t.id !== tasks[0]!.id && t.id !== active.id)!;
    expect(card).not.toContain(`<code>${inactiveNonShown.id}</code>`);
  });

  // ----------------------------------------- Markdown-to-Telegram HTML

  test("markdownToTelegramHtml converts Markdown safely, escapes HTML entities, and preserves snake_case identifiers", () => {
    const md = [
      "### Summary of `t_1923f7eeb335`",
      "",
      "Updated **bold** and *italic* and _also italic_ and ***both*** with `a < b & c > d`.",
      "Identifiers foo_bar_baz and HERALD_HOME stay intact, and raw <script>alert(1)</script> is escaped.",
      "- First item with [docs](https://example.com/a?x=1&y=2)",
      "- Second item with **nested `x**y` code**",
      "> Quoted note with *emphasis*",
      "",
      "```ts",
      "const x = a < b && c > d; // **not bold**",
      "```",
    ].join("\n");

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Summary of <code>t_1923f7eeb335</code></b>");
    expect(html).toContain("<b>bold</b>");
    expect(html).toContain("<i>italic</i>");
    expect(html).toContain("<i>also italic</i>");
    expect(html).toContain("<b><i>both</i></b>");
    expect(html).toContain("<code>a &lt; b &amp; c &gt; d</code>");
    expect(html).toContain("foo_bar_baz and HERALD_HOME");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('• First item with <a href="https://example.com/a?x=1&amp;y=2">docs</a>');
    expect(html).toContain("• Second item with <b>nested <code>x**y</code> code</b>");
    expect(html).toContain("<blockquote>Quoted note with <i>emphasis</i></blockquote>");
    expect(html).toContain(
      '<pre><code class="language-ts">const x = a &lt; b &amp;&amp; c &gt; d; // **not bold**</code></pre>',
    );

    // allowBlockquote: false avoids nested <blockquote> inside <blockquote expandable>.
    const flat = markdownToTelegramHtml("> nested quote", { allowBlockquote: false });
    expect(flat).not.toContain("<blockquote>");
    expect(flat).toContain("│ nested quote");

    // Unclosed markdown delimiters emit literal escaped text without broken HTML tags.
    const unclosed = markdownToTelegramHtml("Unclosed **bold and `code and <tag>");
    expect(unclosed).toBe("Unclosed **bold and `code and &lt;tag&gt;");
  });

  test("hub replies render Markdown as Telegram HTML and fall back to plain text on 400 parse errors", async () => {
    const h = makeHarness(
      [
        { text: "### Done\n- Added **HTML** renderer with `escapeHtml(a < b)`" },
        { text: "**Fallback** with <tag> & `code`" },
      ],
      { chatId: CHAT_ID },
    );

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "status?"));
    await h.orch.idle();
    await pollUntil(() => h.mock.sent.length === 1);
    const firstHtml = h.mock.sent[0]!.text;
    expect(firstHtml).toContain("<b>Done</b>");
    expect(firstHtml).toContain("• Added <b>HTML</b> renderer with <code>escapeHtml(a &lt; b)</code>");

    // Script a 400 parse error for the second reply to verify plain-text fallback.
    h.mock.scriptNext("sendMessage", [
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
      null,
    ]);
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "fallback?"));
    await h.orch.idle();
    await pollUntil(() => h.mock.sent.length === 2);

    const sends = h.mock.byMethod("sendMessage").slice(-2);
    expect(sends[0]!.payload.parse_mode).toBe("HTML");
    expect(sends[0]!.payload.text).toBe("<b>Fallback</b> with &lt;tag&gt; &amp; <code>code</code>");
    expect(sends[1]!.payload.parse_mode).toBeUndefined();
    expect(sends[1]!.payload.text).toBe("Fallback with <tag> & code");
  });

  // ----------------------------------------- Executive summary & diff stat

  test("extractExecutiveSummary strips leading intermediate worker chatter when a final structured report follows", () => {
    const raw = [
      "Let me read the files and run tests first.",
      "Tests are still running in the background; waiting for completion...",
      "Waiting for background command to finish...",
      "",
      "## Summary",
      "Upgraded Telegram rendering to **HTML** with expandable blockquotes.",
      "Added inline action buttons and `/task` `/wave` commands.",
      "",
      "### Details",
      "- `src/channels/telegram.ts`: HTML renderer and callbacks",
      "- `test/telegram.test.ts`: regression coverage",
    ].join("\n");

    const extracted = extractExecutiveSummary(raw);
    expect(extracted.summary).toContain("Upgraded Telegram rendering to **HTML**");
    expect(extracted.summary).not.toContain("background");
    expect(extracted.summary).not.toContain("Let me read");
    expect(extracted.details).toContain("`src/channels/telegram.ts`");
    expect(extracted.details).not.toContain("still running in the background");
  });

  test("parseDiffStat extracts changed file paths and insertion/deletion counts", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      "-old line",
      "+new line 1",
      "+new line 2",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -5,1 +5,0 @@",
      "-removed",
    ].join("\n");

    const stat = parseDiffStat(diff);
    expect(stat.totalAdded).toBe(2);
    expect(stat.totalRemoved).toBe(2);
    expect(stat.files).toEqual([
      { path: "src/a.ts", added: 2, removed: 1 },
      { path: "src/b.ts", added: 0, removed: 1 },
    ]);
  });

  test("done card shows compact file/commit metadata and <blockquote expandable> details", async () => {
    const h = makeHarness([], { chatId: CHAT_ID, verbosity: "normal" });
    const task = createTask(h.db, { title: "Rich cards", projectSlug: "demo", workflow: "single-pass", body: "" });
    startTask(h.db, task.id, { workspacePath: "/tmp/wt", branchName: "herald/rich" });
    saveTaskDiffSnapshot(h.db, task.id, {
      diff: [
        "diff --git a/src/channels/telegram.ts b/src/channels/telegram.ts",
        "--- a/src/channels/telegram.ts",
        "+++ b/src/channels/telegram.ts",
        "@@ -1,1 +1,3 @@",
        "-old",
        "+new1",
        "+new2",
      ].join("\n"),
      commits: ["abc1234 feat: rich telegram cards", "def5678 test: add telegram tests"],
    });
    completeTask(h.db, task.id, "All done");

    const notice = [
      `Task ${task.id} done (demo): Rich cards · branch: herald/rich · PR: https://github.com/org/repo/pull/42`,
      "",
      "Waiting for background command to finish...",
      "",
      "## Summary",
      "Implemented **Telegram HTML** cards.",
      "",
      "### Details",
      "- Added expandable blockquote",
      "- Added inline buttons",
    ].join("\n");
    expect(await h.channel.sendNotice(notice)).toBe(true);

    const card = h.mock.sent.at(-1)!.text;
    expect(card).toContain('✅ <b>Done (demo): Rich cards</b> · <a href="https://github.com/org/repo/pull/42">PR</a>');
    expect(card).toContain("📁 1 files (+2/-1)");
    expect(card).toContain("📝 2 commits");
    expect(card).toContain("<code>herald/rich</code>");
    expect(card).toContain("Implemented <b>Telegram HTML</b> cards.");
    expect(card).not.toContain("Waiting for background command");
    expect(card).toContain("<blockquote expandable>");
    expect(card).toContain("<code>abc1234</code> feat: rich telegram cards");
  });

  // ----------------------------------------- Inline button callbacks

  test("inline Details/Diff/Timeline/Retry callbacks work end-to-end and attach .md/.diff documents", async () => {
    const sampleDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,1 +1,2 @@",
      "-old",
      "+new line",
      `+secret=${SECRET}`,
    ].join("\n");
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "normal",
      getTaskDiff: async () => ({
        available: true,
        branch: "herald/live",
        baseBranch: "main",
        diff: sampleDiff,
        truncated: false,
        commits: ["111aaaa feat: live commit"],
        dirtyFiles: ["src/wip.ts"],
      }),
    });

    // 1. Short failed task -> inline HTML Full Report, live Diff + .diff doc, Timeline, Retry
    const task = createTask(h.db, { title: "Fix parser", projectSlug: "demo", workflow: "gated", body: "Parse inputs" });
    startTask(h.db, task.id, { workspacePath: "/tmp/wt", branchName: "herald/fix" }, 1700000000);
    insertTaskEvent(h.db, task.id, "judge_verdict", { verdict: "CHANGES_REQUESTED", reason: "Edge case" }, 1700000030);
    failTask(h.db, task.id, `Parse failed with ${SECRET}`, 1700000060);

    // [Full Report] for short report -> inline HTML message (no document)
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_report:${task.id}`, 1001));
    await sleep(40);
    expect(h.mock.sentDocuments).toHaveLength(0);
    const shortReport = h.mock.sent.at(-1)!.text;
    expect(shortReport).toContain("<b>Fix parser</b>");
    expect(shortReport).toContain(task.id);
    expect(shortReport).toContain("[REDACTED]");
    expect(shortReport).not.toContain(SECRET);

    // [Diff / Files] -> falls back to live getTaskDiff, lists files + commits + dirty + [Send .diff] button
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_diff:${task.id}`, 1001));
    await sleep(40);
    const diffMsg = h.mock.sent.at(-1)!.text;
    expect(diffMsg).toContain("<b>📊 Diff / Files</b>");
    expect(diffMsg).toContain("<code>src/app.ts</code> (+2/-1)");
    expect(diffMsg).toContain("<code>111aaaa</code> feat: live commit");
    expect(diffMsg).toContain("<code>src/wip.ts</code>");
    const diffSend = h.mock.byMethod("sendMessage").at(-1)!;
    const diffKb = (diffSend.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(diffKb[0]![0]!.callback_data).toBe(`task_diff_file:${task.id}`);

    // [Send .diff] -> sends redacted .diff document
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_diff_file:${task.id}`, 1002));
    await sleep(40);
    expect(h.mock.sentDocuments).toHaveLength(1);
    expect(h.mock.sentDocuments[0]!.filename).toBe(`${task.id}.diff`);
    expect(h.mock.sentDocuments[0]!.content).toContain("[REDACTED]");
    expect(h.mock.sentDocuments[0]!.content).not.toContain(SECRET);

    // [Timeline] -> shows chronological events
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_timeline:${task.id}`, 1001));
    await sleep(40);
    const timelineMsg = h.mock.sent.at(-1)!.text;
    expect(timelineMsg).toContain("<b>🕒 Timeline</b>");
    expect(timelineMsg).toContain("<b>judge_verdict</b>");
    expect(timelineMsg).toContain("<b>failed</b>");
    expect(timelineMsg).not.toContain(SECRET);

    // [Retry] -> re-queues failed task, wakes dispatcher, updates keyboard
    expect(getTask(h.db, task.id)?.status).toBe("failed");
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_retry:${task.id}`, 1001));
    await sleep(40);
    expect(getTask(h.db, task.id)?.status).toBe("ready");
    expect(h.wakes.count).toBe(1);
    expect(h.mock.byMethod("editMessageReplyMarkup")).toHaveLength(1);
    expect(h.mock.sent.at(-1)!.text).toContain(`🔁 Task ${task.id} re-queued via Telegram`);

    // Second [Retry] click on now-ready task answers gracefully without error
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_retry:${task.id}`, 1001));
    expect(h.mock.byMethod("answerCallbackQuery").at(-1)!.payload.text).toBe("Cannot retry (ready)");

    // 2. Large report (>3500 chars) -> attaches a .md document instead of huge inline text
    const bigTask = createTask(h.db, { title: "Huge report", projectSlug: "demo", workflow: "single-pass", body: "" });
    startTask(h.db, bigTask.id);
    completeTask(h.db, bigTask.id, `Detail line with ${SECRET}.\n`.repeat(200));
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, `task_report:${bigTask.id}`, 1005));
    await sleep(40);
    expect(h.mock.sentDocuments).toHaveLength(2);
    expect(h.mock.sentDocuments[1]!.filename).toBe(`${bigTask.id}-report.md`);
    expect(h.mock.sentDocuments[1]!.content).toContain("# Huge report");
    expect(h.mock.sentDocuments[1]!.content).toContain("[REDACTED]");
    expect(h.mock.sentDocuments[1]!.content).not.toContain(SECRET);
  });

  test("stranger callbacks for Details/Diff/Timeline/Retry/Wave are silently dropped with zero DB mutations", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const [task] = createWaveTasks(h.db, "w_sec", [
      { key: "a", title: "Sensitive task", projectSlug: "demo", workflow: "single-pass" },
    ]);
    startTask(h.db, task!.id);
    failTask(h.db, task!.id, "failed");

    const callbacks = [
      `task_report:${task!.id}`,
      `task_diff:${task!.id}`,
      `task_diff_file:${task!.id}`,
      `task_timeline:${task!.id}`,
      `task_retry:${task!.id}`,
      `task_inspect:${task!.id}`,
      "wave_report:w_sec",
    ];
    for (const data of callbacks) {
      await h.channel.handleIncomingUpdate(callbackUpdate(999, data, 1001));
    }
    await sleep(40);

    expect(h.mock.calls).toHaveLength(0);
    expect(h.wakes.count).toBe(0);
    expect(getTask(h.db, task!.id)?.status).toBe("failed");
  });

  // ----------------------------------------- Mobile /task & /wave commands

  test("/task <id>, /task_<id>, /wave <id>, and /wave_<id> render rich HTML cards + inline buttons on Telegram", async () => {
    const h = makeHarness([], { chatId: CHAT_ID });
    const [t1, t2] = createWaveTasks(h.db, "w_42", [
      { key: "api", title: "Build API", projectSlug: "demo", workflow: "single-pass" },
      { key: "ui", title: "Build UI", projectSlug: "demo", workflow: "single-pass", dependsOn: ["api"] },
    ]);
    startTask(h.db, t1!.id, { workspacePath: "/tmp/wt", branchName: "herald/api" });
    saveTaskDiffSnapshot(h.db, t1!.id, {
      diff: "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -1,0 +1,2 @@\n+a\n+b\n",
      commits: ["aaa1111 feat: add api"],
    });
    completeTask(h.db, t1!.id, "Built **API** cleanly.\n\n- Added endpoint\n- Added tests");
    startTask(h.db, t2!.id);
    failTask(h.db, t2!.id, "Build failed on CSS");

    // 1. /task <id>
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, `/task ${t1!.id}`));
    await sleep(40);
    const taskCard = h.mock.sent.at(-1)!.text;
    expect(taskCard).toStartWith("✅ <b>Done (demo): Build API</b>");
    expect(taskCard).toContain("📁 1 files (+2/-0)");
    expect(taskCard).toContain("📝 1 commits");
    expect(taskCard).toContain("Built <b>API</b> cleanly.");
    const t1Kb = (
      h.mock.byMethod("sendMessage").at(-1)!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(t1Kb.flat().map((b) => b.callback_data)).toEqual([
      `task_report:${t1!.id}`,
      `task_diff:${t1!.id}`,
      `task_timeline:${t1!.id}`,
    ]);

    // 2. /task_<id> deep-link form (including @botname suffix!)
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, `/task_${t2!.id}@${BOT_USERNAME}`));
    await sleep(40);
    const deepLinkCard = h.mock.sent.at(-1)!.text;
    expect(deepLinkCard).toStartWith("❌ <b>Failed (demo): Build UI</b>");
    expect(deepLinkCard).toContain("Build failed on CSS");
    const t2Kb = (
      h.mock.byMethod("sendMessage").at(-1)!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(t2Kb.flat().map((b) => b.callback_data)).toContain(`task_retry:${t2!.id}`);

    // 3. /wave <id> -> formatted wave card with /task_<id> deep links + buttons
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/wave w_42"));
    await sleep(40);
    const waveCard = h.mock.sent.at(-1)!.text;
    expect(waveCard).toContain("🏁 <b>Wave <code>w_42</code></b>");
    expect(waveCard).toContain("✅ 1/2");
    expect(waveCard).toContain(`/task_${t1!.id}`);
    expect(waveCard).toContain(`/task_${t2!.id}`);
    const waveKb = (
      h.mock.byMethod("sendMessage").at(-1)!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(waveKb.flat().map((b) => b.callback_data)).toContain("wave_report:w_42");
    expect(waveKb.flat().map((b) => b.callback_data)).toContain(`task_inspect:${t2!.id}`);

    // 4. Tapping wave_report:w_42 sends formatted wave report
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, "wave_report:w_42", 1010));
    await sleep(40);
    expect(h.mock.sent.at(-1)!.text).toContain("<b>Wave <code>w_42</code></b>");

    // 5. Bare /wave lists waves with /wave_<id> deep link; /wave_w_42 works too
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/wave"));
    await sleep(40);
    expect(h.mock.sent.at(-1)!.text).toContain("/wave_w_42");

    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/wave_w_42"));
    await sleep(40);
    expect(h.mock.sent.at(-1)!.text).toContain("🏁 <b>Wave <code>w_42</code></b>");

    // 6. Unknown task & wave reply cleanly without triggering a model turn
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/task t_nope"));
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/wave no_wave"));
    await sleep(40);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("Task t_nope not found."))).toBe(true);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("Wave no_wave not found."))).toBe(true);
    expect(h.runner.prompts).toHaveLength(0);
  });

  test("/update checks updates, attaches owner-only update_install inline button, rejects strangers, and delivers restart notice before triggering restart", async () => {
    const timeline: string[] = [];
    let checkRes: { current: string; latest: string; updateAvailable: boolean; checkedAt: number } | null = {
      current: "0.20.0",
      latest: "0.20.0",
      updateAvailable: false,
      checkedAt: 1000,
    };
    let checkCalls = 0;
    let runCalls = 0;

    const h = makeHarness([], {
      chatId: CHAT_ID,
      checkUpdate: async () => {
        checkCalls += 1;
        return checkRes;
      },
      runUpdate: async () => {
        runCalls += 1;
        timeline.push("run_update");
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
            timeline.push(`trigger_restart:sent=${h.mock.sent.length}`);
          },
        };
      },
    });

    // 1. Stranger sending /update, /update now, or clicking update_install -> zero API/update calls
    const strangerId = 99999;
    await h.channel.handleIncomingUpdate(textUpdate(strangerId, "/update"));
    await h.channel.handleIncomingUpdate(textUpdate(strangerId, "/update now"));
    await h.channel.handleIncomingUpdate(callbackUpdate(strangerId, "update_install", 2001));
    await sleep(40);
    expect(checkCalls).toBe(0);
    expect(runCalls).toBe(0);
    expect(h.mock.calls).toHaveLength(0);

    // 2. Owner /update when already up-to-date
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/update"));
    await sleep(40);
    expect(h.mock.sent.at(-1)!.text).toBe("✅ Herald is up to date (v0.20.0)");

    // 3. Owner /update when update available -> attaches inline button `⬆️ Install v0.20.0` (callback `update_install`)
    checkRes = { current: "0.19.0", latest: "0.20.0", updateAvailable: true, checkedAt: 1001 };
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/update"));
    await sleep(40);
    const availMsg = h.mock.byMethod("sendMessage").at(-1)!;
    expect(String(availMsg.payload.text)).toContain("v0.19.0 -&gt; v0.20.0");
    const kb = (
      availMsg.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(kb).toEqual([[{ text: "⬆️ Install v0.20.0", callback_data: "update_install" }]]);

    // 4. Owner taps `update_install` -> answers callback, clears keyboard, sends restart notice BEFORE triggerRestart
    const sentBeforeClick = h.mock.sent.length;
    await h.channel.handleIncomingUpdate(callbackUpdate(OWNER_ID, "update_install", 2002));
    await sleep(40);
    expect(runCalls).toBe(1);
    expect(
      h.mock
        .byMethod("answerCallbackQuery")
        .some((c) => c.payload.text === TELEGRAM_I18N.en.toastUpdating),
    ).toBe(true);
    expect(h.mock.sent.at(-1)!.text).toBe(
      "⏳ Updating Herald v0.19.0 -&gt; v0.20.0 — restarting daemon…",
    );
    // Restart was triggered AFTER the restarting notice was delivered to Telegram.
    expect(timeline).toEqual(["run_update", `trigger_restart:sent=${sentBeforeClick + 1}`]);

    // 5. Owner sends `/update now` directly -> runs safe flow too
    timeline.length = 0;
    const sentBeforeNow = h.mock.sent.length;
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/update now"));
    await sleep(40);
    expect(runCalls).toBe(2);
    expect(h.mock.sent.at(-1)!.text).toBe(
      "⏳ Updating Herald v0.19.0 -&gt; v0.20.0 — restarting daemon…",
    );
    expect(timeline).toEqual(["run_update", `trigger_restart:sent=${sentBeforeNow + 1}`]);

    // 6. Russian locale renders localized button and restarting notice
    h.channel.updateLanguage("ru");
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/update"));
    await sleep(40);
    const ruMsg = h.mock.byMethod("sendMessage").at(-1)!;
    const ruKb = (
      ruMsg.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(ruKb).toEqual([[{ text: "⬆️ Установить v0.20.0", callback_data: "update_install" }]]);
    expect(h.runner.prompts).toHaveLength(0);
  });

  // ----------------------------------------- Periodic typing heartbeat

  test("typing heartbeat fires immediately on turn_started, repeats during long turn, and stops cleanly on turn_completed", async () => {
    let releaseTurn: () => void = () => {};
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const h = makeHarness(
      [
        {
          text: "done thinking",
          beforeComplete: async () => {
            await turnGate;
          },
        },
      ],
      { chatId: CHAT_ID, typingIntervalMs: 30 },
    );

    await h.channel.start();
    try {
      await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "think slowly"));
      await pollUntil(() => h.mock.byMethod("sendChatAction").length >= 1);
      expect(h.mock.byMethod("sendChatAction")[0]!.payload).toEqual({
        chat_id: CHAT_ID,
        action: "typing",
      });

      // Repeats on interval while the turn remains active.
      await pollUntil(() => h.mock.byMethod("sendChatAction").length >= 3);

      releaseTurn();
      await h.orch.idle();
      await h.channel.flushOutbound();
      expect(h.mock.sendMessagePayloads().some((t) => t.includes("done thinking"))).toBe(true);

      const countAfterComplete = h.mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(h.mock.byMethod("sendChatAction").length).toBe(countAfterComplete);
    } finally {
      releaseTurn();
      await h.channel.stop();
      await h.orch.stop();
    }
  });

  test("typing heartbeat stops cleanly on turn_error, session_reset, and channel.stop()", async () => {
    // 1. turn_error
    let releaseErrTurn: () => void = () => {};
    const errGate = new Promise<void>((resolve) => {
      releaseErrTurn = resolve;
    });
    const hErr = makeHarness(
      [
        {
          beforeComplete: async () => {
            await errGate;
          },
          throw: new Error("upstream failed"),
        },
      ],
      { chatId: CHAT_ID, typingIntervalMs: 30 },
    );
    await hErr.channel.start();
    try {
      await hErr.orch.handleUserMessage("cli", "trigger error");
      await pollUntil(() => hErr.mock.byMethod("sendChatAction").length >= 2);
      releaseErrTurn();
      await hErr.orch.idle();
      await hErr.channel.flushOutbound();
      await sleep(20);
      const countAfterErr = hErr.mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(hErr.mock.byMethod("sendChatAction").length).toBe(countAfterErr);
      expect(hErr.mock.sendMessagePayloads().some((t) => t.includes("upstream failed"))).toBe(true);
    } finally {
      releaseErrTurn();
      await hErr.channel.stop();
      await hErr.orch.stop();
    }

    // 2. session_reset (/new while a turn is still pending)
    let releaseResetTurn: () => void = () => {};
    const resetGate = new Promise<void>((resolve) => {
      releaseResetTurn = resolve;
    });
    const hReset = makeHarness(
      [
        {
          text: "cancelled after reset",
          beforeComplete: async () => {
            await resetGate;
          },
        },
      ],
      { chatId: CHAT_ID, typingIntervalMs: 30 },
    );
    await hReset.channel.start();
    try {
      await hReset.orch.handleUserMessage("cli", "long turn before reset");
      await pollUntil(() => hReset.mock.byMethod("sendChatAction").length >= 2);
      await hReset.orch.handleUserMessage("cli", "/new");
      await pollUntil(() => hReset.events.some((e) => e.type === "session_reset"));
      const countAfterReset = hReset.mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(hReset.mock.byMethod("sendChatAction").length).toBe(countAfterReset);
    } finally {
      releaseResetTurn();
      await hReset.channel.stop();
      await hReset.orch.stop();
    }

    // 3. channel.stop() mid-turn
    let releaseStopTurn: () => void = () => {};
    const stopGate = new Promise<void>((resolve) => {
      releaseStopTurn = resolve;
    });
    const hStop = makeHarness(
      [
        {
          text: "never delivered",
          beforeComplete: async () => {
            await stopGate;
          },
        },
      ],
      { chatId: CHAT_ID, typingIntervalMs: 30 },
    );
    await hStop.channel.start();
    try {
      await hStop.orch.handleUserMessage("cli", "turn interrupted by stop");
      await pollUntil(() => hStop.mock.byMethod("sendChatAction").length >= 2);
      await hStop.channel.stop();
      const countAfterStop = hStop.mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(hStop.mock.byMethod("sendChatAction").length).toBe(countAfterStop);
    } finally {
      releaseStopTurn();
      await hStop.channel.stop();
      await hStop.orch.stop();
    }
  });

  test("typing heartbeat pauses during hub approval (taskId === null), resumes when resolved, and ignores task approvals", async () => {
    const { KanbanDispatcher } = await import("../src/kanban/dispatcher");
    let releasePostApproval: () => void = () => {};
    const postApprovalGate = new Promise<void>((resolve) => {
      releasePostApproval = resolve;
    });

    const db = openDatabase(":memory:");
    activeDb = db;
    const config = makeConfig();
    const dispatcher = new KanbanDispatcher({
      db,
      config,
      secrets: [SECRET],
      pipeline: async () => {},
    });
    const runner = new FakeRunner([
      {
        permission: { title: "Run shell", preview: "echo hello" },
        text: "approved and finished",
        beforeComplete: async () => {
          await postApprovalGate;
        },
      },
    ]);
    const events: HubEvent[] = [];
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [SECRET],
      runnerFactory: () => runner,
      cwd: HUB_CWD,
      dispatcher,
      timeouts: { acpIdleTimeoutMs: 60_000, approvalTimeoutMs: 60_000 },
    });
    orch.subscribe((ev) => events.push(ev));
    const bot = new Bot(TOKEN, { botInfo: { ...BOT_INFO } });
    const mock = new TelegramMock();
    mock.install(bot);
    const channel = new TelegramChannel({
      bot,
      orchestrator: orch,
      db,
      secrets: [SECRET],
      allowedUserIds: [OWNER_ID],
      chatId: CHAT_ID,
      typingIntervalMs: 30,
      log: () => {},
    });

    await channel.start();
    try {
      await orch.handleUserMessage("cli", "run command with approval");
      await pollUntil(() => mock.byMethod("sendMessage").some((c) => c.payload.reply_markup !== undefined));
      expect(mock.byMethod("sendChatAction").length).toBeGreaterThanOrEqual(1);

      // While waiting for hub approval (taskId === null), typing must stay paused.
      const countWhileWaiting = mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(mock.byMethod("sendChatAction").length).toBe(countWhileWaiting);

      // Resolve the hub approval -> typing resumes immediately and ticks again.
      const approval = events.find((e) => e.type === "approval_needed") as {
        approval: { approvalId: string };
      };
      const prompt = mock.sent.find((m) => m.text.includes("🔐 Approval required"))!;
      await channel.handleIncomingUpdate(
        callbackUpdate(OWNER_ID, `approve:${approval.approval.approvalId}`, prompt.messageId),
      );
      await pollUntil(() => mock.byMethod("sendChatAction").length >= countWhileWaiting + 2);

      // A background Kanban task approval (taskId !== null) must NOT pause active hub turn typing.
      const task = createTask(db, { title: "Bg task", projectSlug: "demo", workflow: "gated", body: "" });
      const taskApproval = dispatcher.approvals.register({
        taskId: task.id,
        title: "git push",
        kind: "tool",
        preview: "git push origin feat",
      });
      const countAtTaskApproval = mock.byMethod("sendChatAction").length;
      await pollUntil(() => mock.byMethod("sendChatAction").length >= countAtTaskApproval + 2);
      expect(orch.resolveApproval(taskApproval.approvalId, true, "cli", "once")).toMatchObject({ ok: true });

      releasePostApproval();
      await orch.idle();
      await channel.flushOutbound();
      expect(mock.sendMessagePayloads().some((t) => t.includes("approved and finished"))).toBe(true);

      const countAfterFinish = mock.byMethod("sendChatAction").length;
      await sleep(110);
      expect(mock.byMethod("sendChatAction").length).toBe(countAfterFinish);
    } finally {
      releasePostApproval();
      await channel.stop();
      await orch.stop();
    }
  });

  test("typing heartbeat is disabled when typingIntervalMs is 0, bot is not running, or chatId is unknown", async () => {
    // 1. typingIntervalMs: 0
    const hDisabled = makeHarness(
      [{ text: "no typing", beforeComplete: async () => await sleep(80) }],
      { chatId: CHAT_ID, typingIntervalMs: 0 },
    );
    await hDisabled.channel.start();
    try {
      await hDisabled.orch.handleUserMessage("cli", "hello");
      await hDisabled.orch.idle();
      await hDisabled.channel.flushOutbound();
      expect(hDisabled.mock.byMethod("sendChatAction")).toHaveLength(0);
    } finally {
      await hDisabled.channel.stop();
      await hDisabled.orch.stop();
    }

    // 2. bot not started (running === false)
    const hStopped = makeHarness(
      [{ text: "not started", beforeComplete: async () => await sleep(80) }],
      { chatId: CHAT_ID, typingIntervalMs: 25 },
    );
    try {
      await hStopped.orch.handleUserMessage("cli", "hello");
      await hStopped.orch.idle();
      await hStopped.channel.flushOutbound();
      expect(hStopped.mock.byMethod("sendChatAction")).toHaveLength(0);
    } finally {
      await hStopped.channel.stop();
      await hStopped.orch.stop();
    }

    // 3. unknown chatId
    const hNoChat = makeHarness(
      [{ text: "no chat", beforeComplete: async () => await sleep(80) }],
      { typingIntervalMs: 25 },
    );
    await hNoChat.channel.start();
    try {
      await hNoChat.orch.handleUserMessage("cli", "hello");
      await hNoChat.orch.idle();
      await hNoChat.channel.flushOutbound();
      expect(hNoChat.mock.byMethod("sendChatAction")).toHaveLength(0);
    } finally {
      await hNoChat.channel.stop();
      await hNoChat.orch.stop();
    }
  });

  test("sendChatAction failures (429, network rejection, sync throw) are swallowed silently without affecting turn delivery", async () => {
    const logs: string[] = [];
    const sleepCalls: number[] = [];
    const h = makeHarness(
      [
        {
          text: "reply after rate limit",
          beforeComplete: async () => {
            await sleep(90);
          },
        },
        {
          text: "reply after network reject",
          beforeComplete: async () => {
            await sleep(50);
          },
        },
        {
          text: "reply after sync throw",
          beforeComplete: async () => {
            await sleep(50);
          },
        },
      ],
      {
        chatId: CHAT_ID,
        typingIntervalMs: 25,
        log: (m) => logs.push(m),
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );

    h.mock.scriptNext("sendChatAction", [
      { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } },
      { ok: false, error_code: 500, description: "Internal Server Error" },
      null,
    ]);

    await h.channel.start();
    try {
      // Turn 1: Telegram 429 + 500 errors on sendChatAction are swallowed without retry sleep or logs.
      await h.orch.handleUserMessage("cli", "turn 1");
      await h.orch.idle();
      await h.channel.flushOutbound();
      expect(h.mock.byMethod("sendChatAction").length).toBeGreaterThanOrEqual(2);
      expect(h.mock.sendMessagePayloads().some((t) => t.includes("reply after rate limit"))).toBe(true);
      expect(sleepCalls).toEqual([]);
      expect(logs).toEqual([]);

      // Turn 2: direct rejected promise (network error).
      let rejectCalls = 0;
      (h.bot.api as unknown as { sendChatAction: (...args: unknown[]) => Promise<unknown> }).sendChatAction =
        () => {
          rejectCalls += 1;
          return Promise.reject(new Error("ECONNRESET"));
        };
      await h.orch.handleUserMessage("cli", "turn 2");
      await h.orch.idle();
      await h.channel.flushOutbound();
      expect(rejectCalls).toBeGreaterThanOrEqual(1);
      expect(h.mock.sendMessagePayloads().some((t) => t.includes("reply after network reject"))).toBe(true);
      expect(logs).toEqual([]);

      // Turn 3: synchronous throw.
      let syncThrowCalls = 0;
      (h.bot.api as unknown as { sendChatAction: (...args: unknown[]) => Promise<unknown> }).sendChatAction =
        () => {
          syncThrowCalls += 1;
          throw new Error("sync failure");
        };
      await h.orch.handleUserMessage("cli", "turn 3");
      await h.orch.idle();
      await h.channel.flushOutbound();
      expect(syncThrowCalls).toBeGreaterThanOrEqual(1);
      expect(h.mock.sendMessagePayloads().some((t) => t.includes("reply after sync throw"))).toBe(true);
      expect(logs).toEqual([]);
    } finally {
      await h.channel.stop();
      await h.orch.stop();
    }
  });

  test("backwards compatibility: mock bot omitting sendChatAction handles turns cleanly without errors", async () => {
    const logs: string[] = [];
    const h = makeHarness(
      [
        {
          text: "works without sendChatAction",
          beforeComplete: async () => {
            await sleep(60);
          },
        },
      ],
      { chatId: CHAT_ID, typingIntervalMs: 25, log: (m) => logs.push(m) },
    );

    Object.defineProperty(h.bot.api, "sendChatAction", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    await h.channel.start();
    try {
      await h.orch.handleUserMessage("cli", "hello without sendChatAction");
      await h.orch.idle();
      await h.channel.flushOutbound();
      expect(h.mock.byMethod("sendChatAction")).toHaveLength(0);
      expect(h.mock.sendMessagePayloads().some((t) => t.includes("works without sendChatAction"))).toBe(true);
      expect(logs).toEqual([]);
    } finally {
      await h.channel.stop();
      await h.orch.stop();
    }
  });

  test("/retro [days] and /doctor reply directly in Telegram (even in quiet verbosity), redact secrets, reject strangers, and start zero model turns", async () => {
    const retroDays: number[] = [];
    let doctorCalls = 0;
    const h = makeHarness([], {
      chatId: CHAT_ID,
      verbosity: "quiet",
      runRetro: (days) => {
        retroDays.push(days);
        return `📊 Herald retro (last ${days}d)\nTasks: total=2 (done=2) · secret=${SECRET}`;
      },
      runDoctor: async () => {
        doctorCalls += 1;
        return `✅ Herald doctor — all checks healthy (secret=${SECRET})`;
      },
    });

    // Stranger is silently ignored -> zero calls
    const strangerId = 88888;
    await h.channel.handleIncomingUpdate(textUpdate(strangerId, "/retro"));
    await h.channel.handleIncomingUpdate(textUpdate(strangerId, "/doctor"));
    await sleep(40);
    expect(retroDays).toEqual([]);
    expect(doctorCalls).toBe(0);
    expect(h.mock.calls).toHaveLength(0);

    // Owner /retro (default 7d)
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/retro"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("Herald retro (last 7d)")));

    // Owner /retro@herald_test_bot 14
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/retro@herald_test_bot 14"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("Herald retro (last 14d)")));

    // Owner /retro 0 -> validation error
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/retro 0"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("Usage: /retro [days]")));

    // Owner /doctor@herald_test_bot
    await h.channel.handleIncomingUpdate(textUpdate(OWNER_ID, "/doctor@herald_test_bot"));
    await pollUntil(() => h.mock.sendMessagePayloads().some((t) => t.includes("Herald doctor — all checks healthy")));

    expect(retroDays).toEqual([7, 14]);
    expect(doctorCalls).toBe(1);
    expect(h.runner.prompts).toHaveLength(0);

    // Zero secret leakage across all Telegram payloads
    const allText = h.mock.sendMessagePayloads().join("\n");
    expect(allText).toContain("[REDACTED]");
    expect(allText).not.toContain(SECRET);
    expect(allText).not.toContain(TOKEN);
  });
});
