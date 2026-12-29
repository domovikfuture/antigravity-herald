// Offline tests for Telegram media (chat-ops spec §3.3, §3.4, §3.5): a mocked
// grammy API transport records every call and a scripted hub emits raw events,
// so no network access and no live orchestrator are needed anywhere here.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot, InputFile } from "grammy";
import type { Update } from "grammy/types";
import type { BodyInit } from "bun";
import { openDatabase } from "../src/db";
import type { Database } from "bun:sqlite";
import { TelegramChannel } from "../src/channels/telegram";
import { formatBytes } from "../src/media";
import type { Attachment } from "../src/media";
import type { HandleResult, HubEvent, HubListener, HubOrchestrator, HubSource } from "../src/hub/orchestrator";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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
/** 2023-11-14T22:13:20Z — the fixed channel clock for saved file names. */
const FIXED_NOW = 1_700_000_000;
const FIXED_STAMP = "20231114-221320";
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 9, 8]);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Writes a fixture file into a per-test temp dir and returns its path. */
function writeFixture(name: string, bytes: Uint8Array = PNG_BYTES): string {
  const dir = makeTempDir("herald-tg-media-fixture-");
  const filePath = join(dir, name);
  writeFileSync(filePath, bytes);
  return filePath;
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

/** Waits for the channel's send queue to drain and the call log to settle. */
async function drainQueue(mock: TelegramMock, count: number): Promise<void> {
  await pollUntil(() => mock.calls.length >= count);
  await sleep(40);
}

// ---------------------------------------------------------------------------
// Scripted hub: records handleUserMessage calls and emits raw hub events
// ---------------------------------------------------------------------------

class FakeHub {
  readonly submitted: { source: HubSource; content: string; attachments?: Attachment[] }[] = [];
  private readonly listeners: HubListener[] = [];

  subscribe(listener: HubListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** Test entry point: pushes one raw hub event through every subscriber. */
  emit(event: HubEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  async handleUserMessage(
    source: HubSource,
    content: string,
    attachments?: Attachment[],
  ): Promise<HandleResult> {
    this.submitted.push({ source, content, attachments });
    return { ok: true, messageId: 1, queued: 1 };
  }

  resolveApproval(): { ok: false; reason: "not_found" } {
    return { ok: false, reason: "not_found" };
  }
}

// ---------------------------------------------------------------------------
// Mock Telegram API transport (copied harness from test/telegram.test.ts,
// extended for getFile / sendPhoto / sendDocument)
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

interface SentFile {
  method: string;
  chatId: number;
  filename: string | undefined;
  caption: string | undefined;
}

type ScriptedFailure = {
  ok: false;
  error_code: number;
  description: string;
  parameters?: { retry_after?: number };
};

class TelegramMock {
  readonly calls: RecordedCall[] = [];
  readonly sent: SentMessage[] = [];
  readonly sentFiles: SentFile[] = [];
  private nextMessageId = 1000;
  private readonly liveText = new Map<number, string>();
  private readonly scripts = new Map<string, (ScriptedFailure | null)[]>();
  private readonly filePaths = new Map<string, string>();

  /** Scripts the next outcomes for `method`; `null` entries use the normal handler. */
  scriptNext(method: string, results: (ScriptedFailure | null)[]): void {
    this.scripts.set(method, [...results]);
  }

  /** Bot API `file_path` returned by getFile for a file_id. */
  setFilePath(fileId: string, filePath: string): void {
    this.filePaths.set(fileId, filePath);
  }

  install(bot: Bot): void {
    const handler = async (
      _prev: unknown,
      method: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error_code: number; description: string }> => {
      const record = payload as Record<string, unknown>;
      this.calls.push({ method, payload: record });
      const scripted = this.scripts.get(method);
      if (scripted !== undefined && scripted.length > 0) {
        const next = scripted.shift();
        if (next !== null && next !== undefined) return next;
      }
      if (method === "getMe") return { ok: true, result: BOT_INFO };
      if (method === "deleteWebhook") return { ok: true, result: true };
      if (method === "answerCallbackQuery") return { ok: true, result: true };
      if (method === "getFile") {
        const fileId = String(record.file_id ?? "");
        const filePath = this.filePaths.get(fileId);
        return {
          ok: true,
          result: {
            file_id: fileId,
            file_unique_id: "u",
            file_size: 100,
            ...(filePath !== undefined ? { file_path: filePath } : {}),
          },
        };
      }
      if (method === "sendPhoto" || method === "sendDocument") {
        const file = (record.photo ?? record.document) as InputFile | undefined;
        const caption = record.caption;
        this.sentFiles.push({
          method,
          chatId: Number(record.chat_id),
          filename: file instanceof InputFile ? file.filename : undefined,
          caption: typeof caption === "string" ? caption : undefined,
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
// fetch stub for inbound downloads (the Bot API file URL)
// ---------------------------------------------------------------------------

let originalFetch: typeof globalThis.fetch | null = null;

/** Maps Bot API file URLs to canned responses; undefined URL throws. */
function stubFetch(responder: (url: string) => { status: number; body: Uint8Array } | undefined): void {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const canned = responder(url);
    if (canned === undefined) throw new Error(`unexpected fetch: ${url}`);
    return new Response(canned.body as unknown as BodyInit, { status: canned.status });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// Update builders
// ---------------------------------------------------------------------------

let updateSeq = 1;
let messageSeq = 5000;

function userBody(id: number) {
  return { id, is_bot: false, first_name: "Owner" };
}

function photoUpdate(fromId: number, caption?: string): Update {
  const message: Record<string, unknown> = {
    message_id: ++messageSeq,
    from: userBody(fromId),
    chat: { id: CHAT_ID, type: "private" },
    date: 1700000000,
    photo: [
      { file_id: "ph_small", file_unique_id: "s", width: 90, height: 90 },
      { file_id: "ph_med", file_unique_id: "m", width: 320, height: 320 },
      { file_id: "ph_large", file_unique_id: "l", width: 800, height: 800 },
    ],
  };
  if (caption !== undefined) message.caption = caption;
  return { update_id: updateSeq++, message } as unknown as Update;
}

function documentUpdate(
  fromId: number,
  document: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
  },
  caption?: string,
): Update {
  const message: Record<string, unknown> = {
    message_id: ++messageSeq,
    from: userBody(fromId),
    chat: { id: CHAT_ID, type: "private" },
    date: 1700000000,
    document: { file_unique_id: "u", ...document },
  };
  if (caption !== undefined) message.caption = caption;
  return { update_id: updateSeq++, message } as unknown as Update;
}

function stickerUpdate(fromId: number): Update {
  return {
    update_id: updateSeq++,
    message: {
      message_id: ++messageSeq,
      from: userBody(fromId),
      chat: { id: CHAT_ID, type: "private" },
      date: 1700000000,
      sticker: {
        file_id: "x",
        file_unique_id: "x",
        width: 1,
        height: 1,
        is_animated: false,
        is_video: false,
        type: "regular",
        file_size: 1,
      },
    },
  } as unknown as Update;
}

function assistantMessageEvent(id: number, content: string, files?: string[]): HubEvent {
  return {
    type: "message",
    message: { id, taskId: null, role: "assistant", source: "system", content, createdAt: 0 },
    ...(files !== undefined ? { files } : {}),
  } as unknown as HubEvent;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  db: Database;
  hub: FakeHub;
  channel: TelegramChannel;
  mock: TelegramMock;
  home: string;
  inboxDir: string;
}

interface HarnessOptions {
  chatId?: number;
  maxAttachmentBytes?: number;
  maxInboundBytes?: number;
  longMessages?: "chunk" | "document";
  inboxDir?: string;
  now?: () => number;
}

let activeDb: Database | null = null;

function makeHarness(options: HarnessOptions = {}): Harness {
  const db = openDatabase(":memory:");
  activeDb = db;
  const hub = new FakeHub();
  const home = makeTempDir("herald-tg-media-home-");
  const inboxDir = options.inboxDir ?? join(home, "inbox");
  const bot = new Bot(TOKEN, { botInfo: { ...BOT_INFO } });
  const mock = new TelegramMock();
  mock.install(bot);
  const channel = new TelegramChannel({
    bot,
    orchestrator: hub as unknown as HubOrchestrator,
    db,
    secrets: [],
    allowedUserIds: [OWNER_ID],
    ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
    ...(options.maxAttachmentBytes !== undefined ? { maxAttachmentBytes: options.maxAttachmentBytes } : {}),
    ...(options.maxInboundBytes !== undefined ? { maxInboundBytes: options.maxInboundBytes } : {}),
    ...(options.longMessages !== undefined ? { longMessages: options.longMessages } : {}),
    inboxDir,
    now: options.now ?? (() => FIXED_NOW),
    log: () => {}, // failures are asserted via the call log
  });
  return { db, hub, channel, mock, home, inboxDir };
}

afterEach(async () => {
  await sleep(30); // let enqueued queue items drain before the db closes
  if (activeDb !== null) {
    activeDb.close();
    activeDb = null;
  }
  if (originalFetch !== null) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Outbound: deliverFiles (spec §3.3)
// ---------------------------------------------------------------------------

describe("telegram deliverFiles", () => {
  test("turn_completed delivers text then photo then document inside the queue", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    const png = writeFixture("shot.png");
    const pdf = writeFixture("report.pdf", PDF_BYTES);

    h.hub.emit({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    h.hub.emit({
      type: "turn_completed",
      turnId: 1,
      text: "here you go",
      cancelled: false,
      stopReason: "end_turn",
      files: [png, pdf],
    } as HubEvent);
    await drainQueue(h.mock, 3);

    expect(h.mock.calls.map((call) => call.method)).toEqual(["sendMessage", "sendPhoto", "sendDocument"]);
    expect(h.mock.sendMessagePayloads()).toEqual(["here you go"]);
    const photo = h.mock.sentFiles.find((f) => f.method === "sendPhoto")!;
    expect(photo.chatId).toBe(CHAT_ID);
    expect(photo.filename).toBe("shot.png");
    const document = h.mock.sentFiles.find((f) => f.method === "sendDocument")!;
    expect(document.chatId).toBe(CHAT_ID);
    expect(document.filename).toBe("report.pdf");
  });

  test("a missing and an oversized file each produce one notice line; the text still arrives", async () => {
    const h = makeHarness({ chatId: CHAT_ID, maxAttachmentBytes: 10 });
    const big = writeFixture("big.bin", Uint8Array.from(Array.from({ length: 20 }, (_, i) => i)));

    h.hub.emit({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    h.hub.emit({
      type: "turn_completed",
      turnId: 1,
      text: "text first",
      cancelled: false,
      stopReason: "end_turn",
      files: [join(tempDirs[0]!, "does-not-exist.png"), big],
    } as HubEvent);
    await drainQueue(h.mock, 2);

    expect(h.mock.byMethod("sendPhoto")).toHaveLength(0);
    expect(h.mock.byMethod("sendDocument")).toHaveLength(0);
    expect(h.mock.sendMessagePayloads()[0]).toBe("text first");
    const notices = h.mock.sendMessagePayloads().filter((t) => t.startsWith("⚠️"));
    expect(notices).toHaveLength(1); // one message ...
    const lines = notices[0]!.split("\n");
    expect(lines).toHaveLength(2); // ... with one line per file
    expect(lines[0]).toBe(`⚠️ attachment not sent: does-not-exist.png (not found)`);
    expect(lines[1]).toContain(`⚠️ attachment not sent: big.bin (too large`);
  });

  test("a system message event with files (no active turn) delivers text then files", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    const png = writeFixture("cron-shot.png");

    h.hub.emit(assistantMessageEvent(1, "cron output with a picture", [png]));
    await drainQueue(h.mock, 2);

    expect(h.mock.calls.map((call) => call.method)).toEqual(["sendMessage", "sendPhoto"]);
    expect(h.mock.sendMessagePayloads()).toEqual(["cron output with a picture"]);
    expect(h.mock.sentFiles[0]!.filename).toBe("cron-shot.png");
  });

  test("a user message event with files mirrors the notice then sends the files", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    const png = writeFixture("cli-shot.png");

    h.hub.emit({
      type: "message",
      message: { id: 2, taskId: null, role: "user", source: "cli", content: "look at this", createdAt: 0 },
      files: [png],
    } as unknown as HubEvent);
    await drainQueue(h.mock, 2);

    expect(h.mock.calls.map((call) => call.method)).toEqual(["sendMessage", "sendPhoto"]);
    expect(h.mock.sendMessagePayloads()[0]).toBe("💬 look at this");
    expect(h.mock.sentFiles[0]!.filename).toBe("cli-shot.png");
  });

  test("trailing assistant messages keep their files; the dropped final entry is not delivered twice", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    const notePng = writeFixture("note.png");
    const finalPng = writeFixture("final.png");

    h.hub.emit({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    h.hub.emit(assistantMessageEvent(1, "intermediate note", [notePng]));
    h.hub.emit(assistantMessageEvent(2, "final text"));
    h.hub.emit({
      type: "turn_completed",
      turnId: 1,
      text: "final text",
      cancelled: false,
      stopReason: "end_turn",
      files: [finalPng],
    } as HubEvent);
    await drainQueue(h.mock, 4);

    expect(h.mock.calls.map((call) => call.method)).toEqual([
      "sendMessage",
      "sendPhoto",
      "sendMessage",
      "sendPhoto",
    ]);
    expect(h.mock.sendMessagePayloads()).toEqual(["intermediate note", "final text"]);
    expect(h.mock.sentFiles.map((f) => f.filename)).toEqual(["note.png", "final.png"]);
    expect(h.mock.sentFiles.filter((f) => f.filename === "final.png")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Outbound: longMessages = "document" (spec §3.3)
// ---------------------------------------------------------------------------

const LONG_TEXT = "word ".repeat(1000).trimEnd(); // 5000 chars

describe("telegram longMessages document mode", () => {
  test("an over-long final becomes one .md document with a 200-char caption, temp file removed", async () => {
    const h = makeHarness({ chatId: CHAT_ID, longMessages: "document" });
    const tmpDir = join(h.home, "tmp");

    h.hub.emit({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    h.hub.emit({
      type: "turn_completed",
      turnId: 1,
      text: LONG_TEXT,
      cancelled: false,
      stopReason: "end_turn",
    } as HubEvent);
    await pollUntil(() => h.mock.byMethod("sendDocument").length > 0);
    await sleep(40);

    expect(h.mock.byMethod("sendMessage")).toHaveLength(0);
    const document = h.mock.byMethod("sendDocument")[0]!;
    const file = document.payload.document as InputFile;
    expect(file.filename).toMatch(/^\d{8}-\d{6}-[0-9a-f]{8}\.md$/);
    expect(document.payload.caption).toBe(LONG_TEXT.slice(0, 200));
    expect(existsSync(tmpDir)).toBe(true);
    expect(readdirSync(tmpDir)).toEqual([]); // temp file removed after sending
  });

  test("chunk mode keeps sending over-long finals as chunked text messages", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    const ok = await h.channel.sendNotice(LONG_TEXT);
    expect(ok).toBe(true);
    expect(h.mock.byMethod("sendDocument")).toHaveLength(0);
    expect(h.mock.sendMessagePayloads().length).toBeGreaterThan(1);
    expect(h.mock.sendMessagePayloads().join("")).toContain("word word");
  });

  test("an over-long final with a live streaming preview also becomes one .md document; the preview shrinks to the caption", async () => {
    const h = makeHarness({ chatId: CHAT_ID, longMessages: "document" });
    h.hub.emit({ type: "turn_started", turnId: 1, source: "cli" } as HubEvent);
    h.hub.emit({ type: "turn_text_delta", turnId: 1, text: LONG_TEXT.slice(0, 3000) } as HubEvent);
    await pollUntil(() => h.mock.byMethod("sendMessage").length > 0);
    await sleep(40);
    expect(String(h.mock.byMethod("sendMessage")[0]!.payload.text).length).toBeGreaterThan(200);

    h.hub.emit({
      type: "turn_completed",
      turnId: 1,
      text: LONG_TEXT,
      cancelled: false,
      stopReason: "end_turn",
    } as HubEvent);
    await pollUntil(() => h.mock.byMethod("sendDocument").length > 0);
    await sleep(40);

    // The preview is the only text message: no follow-up chunks.
    expect(h.mock.byMethod("sendMessage")).toHaveLength(1);
    expect(h.mock.byMethod("sendDocument")).toHaveLength(1);
    expect(h.mock.byMethod("sendDocument")[0]!.payload.caption).toBe(LONG_TEXT.slice(0, 200));
    const edits = h.mock.byMethod("editMessageText");
    expect(edits.length).toBeGreaterThan(0);
    // Every edit after the final is the caption (no late debounced preview edit of the long text).
    expect(edits.every((edit) => String(edit.payload.text).length <= 200)).toBe(true);
    // "word word …" has no HTML-special characters, so the caption is its own escaping.
    expect(String(edits.at(-1)!.payload.text)).toBe(LONG_TEXT.slice(0, 200));
    expect(readdirSync(join(h.home, "tmp"))).toEqual([]); // temp file removed after sending
  });

  test("approval prompts are never converted to documents, even in document mode", async () => {
    const h = makeHarness({ chatId: CHAT_ID, longMessages: "document" });

    h.hub.emit({
      type: "approval_needed",
      approval: {
        approvalId: "a_long",
        taskId: null,
        title: "Run shell",
        preview: LONG_TEXT,
        kind: "tool",
        createdAt: 0,
      },
    } as unknown as HubEvent);
    await pollUntil(() => h.mock.byMethod("sendMessage").length > 0);
    await sleep(40);

    expect(h.mock.byMethod("sendDocument")).toHaveLength(0);
    expect(h.mock.byMethod("sendMessage").length).toBeGreaterThan(0);
    expect(h.mock.sendMessagePayloads().some((t) => t.includes("🔐 Approval required"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Inbound: photos and documents (spec §3.4)
// ---------------------------------------------------------------------------

describe("telegram inbound media", () => {
  test("a photo is downloaded at the largest size, saved 0600 under inbox/ and submitted", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.setFilePath("ph_large", "photos/file_3.jpg");
    stubFetch((url) => {
      if (url === `https://api.telegram.org/file/bot${TOKEN}/photos/file_3.jpg`) {
        return { status: 200, body: JPEG_BYTES };
      }
      return undefined;
    });

    await h.channel.handleIncomingUpdate(photoUpdate(OWNER_ID, "what is this?"));
    await sleep(50);

    const getFileCalls = h.mock.byMethod("getFile");
    expect(getFileCalls).toHaveLength(1);
    expect(getFileCalls[0]!.payload.file_id).toBe("ph_large"); // largest size

    const savedPath = join(h.inboxDir, `${FIXED_STAMP}-photo_ph_large.jpg`);
    expect(existsSync(savedPath)).toBe(true);
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);
    expect(new Uint8Array(readFileSync(savedPath))).toEqual(JPEG_BYTES);
    expect(statSync(h.inboxDir).mode & 0o777).toBe(0o700);

    expect(h.hub.submitted).toHaveLength(1);
    const submitted = h.hub.submitted[0]!;
    expect(submitted.source).toBe("telegram");
    expect(submitted.content).toBe("what is this?"); // the caption is the text
    const attachment = submitted.attachments?.[0];
    expect(attachment).toEqual({
      path: savedPath,
      kind: "image",
      mimeType: "image/jpeg",
      bytes: JPEG_BYTES.length,
      name: "20231114-221320-photo_ph_large.jpg", // basename of the saved file
    });
  });

  test("a photo without a caption is submitted with the 📎 metadata line", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.setFilePath("ph_large", "photos/file_3.jpg");
    stubFetch((url) =>
      url.endsWith("/photos/file_3.jpg") ? { status: 200, body: JPEG_BYTES } : undefined,
    );

    await h.channel.handleIncomingUpdate(photoUpdate(OWNER_ID));
    await sleep(50);

    expect(h.hub.submitted).toHaveLength(1);
    expect(h.hub.submitted[0]!.content).toBe(
      `📎 photo_ph_large.jpg (image/jpeg, ${formatBytes(JPEG_BYTES.length)})`,
    );
    expect(h.hub.submitted[0]!.attachments?.[0]!.kind).toBe("image");
  });

  test("a document keeps its file_name and falls back to the sender's MIME type", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.setFilePath("doc_1", "documents/report.pdf");
    stubFetch((url) =>
      url.endsWith("/documents/report.pdf") ? { status: 200, body: PDF_BYTES } : undefined,
    );

    await h.channel.handleIncomingUpdate(
      documentUpdate(OWNER_ID, {
        file_id: "doc_1",
        file_name: "report.pdf",
        mime_type: "application/pdf",
        file_size: PDF_BYTES.length,
      }),
    );
    await sleep(50);

    const savedPath = join(h.inboxDir, `${FIXED_STAMP}-report.pdf`);
    expect(existsSync(savedPath)).toBe(true);
    expect(h.hub.submitted).toHaveLength(1);
    expect(h.hub.submitted[0]!.content).toBe(
      `📎 report.pdf (application/pdf, ${formatBytes(PDF_BYTES.length)})`,
    );
    const attachment = h.hub.submitted[0]!.attachments?.[0]!;
    expect(attachment.kind).toBe("document");
    expect(attachment.mimeType).toBe("application/pdf");
  });

  test("an oversized document is rejected before download: no getFile, no submission", async () => {
    const h = makeHarness({ chatId: CHAT_ID, maxInboundBytes: 10 });

    await h.channel.handleIncomingUpdate(
      documentUpdate(OWNER_ID, {
        file_id: "doc_big",
        file_name: "big.pdf",
        file_size: 100,
      }),
    );
    await sleep(50);

    expect(h.mock.byMethod("getFile")).toHaveLength(0);
    expect(h.hub.submitted).toHaveLength(0);
    const replies = h.mock.sendMessagePayloads();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("⚠️");
    expect(replies[0]).toContain("too large");
    expect(replies[0]).toContain("big.pdf");
  });

  test("an oversized document with a caption still delivers the caption, minus the file (spec §13)", async () => {
    const h = makeHarness({ chatId: CHAT_ID, maxInboundBytes: 10 });

    await h.channel.handleIncomingUpdate(
      documentUpdate(OWNER_ID, { file_id: "doc_big", file_name: "big.pdf", file_size: 100 }, "please review"),
    );
    await sleep(50);

    expect(h.mock.byMethod("getFile")).toHaveLength(0);
    expect(h.hub.submitted).toHaveLength(1);
    expect(h.hub.submitted[0]?.content).toBe("please review");
    expect(h.hub.submitted[0]?.attachments).toBeUndefined();
    expect(h.mock.sendMessagePayloads()[0]).toContain("too large");
  });

  test("a getFile failure replies attachment-not-saved and drops the attachment", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.scriptNext("getFile", [{ ok: false, error_code: 400, description: "Bad Request: wrong file id" }]);

    await h.channel.handleIncomingUpdate(photoUpdate(OWNER_ID));
    await sleep(50);

    expect(h.hub.submitted).toHaveLength(0);
    const replies = h.mock.sendMessagePayloads();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("⚠️ attachment not saved");
    expect(replies[0]).toContain("photo_ph_large");
  });

  test("a getFile failure with a caption still submits the caption text alone", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.scriptNext("getFile", [{ ok: false, error_code: 400, description: "Bad Request: wrong file id" }]);

    await h.channel.handleIncomingUpdate(photoUpdate(OWNER_ID, "please look at this"));
    await sleep(50);

    expect(h.hub.submitted).toHaveLength(1);
    expect(h.hub.submitted[0]!.content).toBe("please look at this");
    expect(h.hub.submitted[0]!.attachments).toBeUndefined();
    expect(h.mock.sendMessagePayloads()[0]).toContain("⚠️ attachment not saved");
  });

  test("a body larger than the limit after download is rejected with the ⚠️ line", async () => {
    const h = makeHarness({ chatId: CHAT_ID, maxInboundBytes: 10 });
    h.mock.setFilePath("doc_2", "documents/late.bin");
    stubFetch((url) =>
      url.endsWith("/documents/late.bin")
        ? { status: 200, body: Uint8Array.from(Array.from({ length: 64 }, (_, i) => i)) }
        : undefined,
    );

    await h.channel.handleIncomingUpdate(
      documentUpdate(OWNER_ID, { file_id: "doc_2", file_name: "late.bin" }),
    );
    await sleep(50);

    expect(h.mock.byMethod("getFile")).toHaveLength(1); // downloaded, then rejected
    expect(h.hub.submitted).toHaveLength(0);
    const replies = h.mock.sendMessagePayloads();
    expect(replies[0]).toContain("⚠️");
    expect(replies[0]).toContain("too large");
  });

  test("non-media non-text messages keep the hint, mentioning photos and documents", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    await h.channel.handleIncomingUpdate(stickerUpdate(OWNER_ID));
    await sleep(50);
    expect(h.mock.sendMessagePayloads()).toEqual([
      "Only text messages, voice/audio notes, photos and documents are supported.",
    ]);
  });

  test("media from a stranger is ignored without any API call", async () => {
    const h = makeHarness({ chatId: CHAT_ID });
    h.mock.setFilePath("ph_large", "photos/file_3.jpg");
    stubFetch(() => undefined);

    await h.channel.handleIncomingUpdate(photoUpdate(202));
    await sleep(50);

    expect(h.mock.byMethod("getFile")).toHaveLength(0);
    expect(h.mock.calls).toHaveLength(0);
    expect(h.hub.submitted).toHaveLength(0);
  });
});
