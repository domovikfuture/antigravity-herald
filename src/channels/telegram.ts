// Telegram bot channel (spec section 5.4): a grammy long-polling bot with a
// per-user allowlist, throttled streaming previews, inline approval buttons,
// and reply-to-blocked routing that feeds answers straight into blocked
// Kanban tasks (bypassing the hub turn queue).
//
// Safety properties:
// - Every outbound text passes redactSecrets(text, [...secrets, bot.token]).
// - Every API call is best-effort: failures are logged, never thrown out of
//   event handling, and all sends/edits are serialized through one queue.
// - HTML parse mode always escapes &, <, >; a 400 error retries once as
//   plain text with tags stripped.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Bot, GrammyError, InlineKeyboard, InputFile } from "grammy";
import type { Context } from "grammy";
import type { Message, Update } from "grammy/types";
import type { Database } from "bun:sqlite";
import { defaultHomeDir } from "../config";
import { getHubState, setHubState } from "../db";
import { redactSecrets } from "../redact";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_INBOUND_BYTES,
  type Attachment,
  checkDeliverableFile,
  describeAttachment,
  formatBytes,
  guessMime,
  isImagePath,
} from "../media";
import { getTask, insertTaskEvent, unblockTask } from "../kanban/state";
import { formatPermissionRuleLabel, type ApprovalScope } from "../acp/permissions";
import type { HubApprovalPending, HubEvent, HubOrchestrator } from "../hub/orchestrator";

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

/** task_events.kind used to map a bot question message back to its task. */
export const BLOCKED_QUESTION_EVENT = "blocked_question";

const CHAT_ID_STATE_KEY = "telegram_chat_id";
const DEFAULT_CHUNK_LIMIT = 3800;
const TELEGRAM_HARD_LIMIT = 4096;
const PREVIEW_TAIL_CHARS = 3800;
const APPROVAL_PREVIEW_CHARS = 3000;
const DEFAULT_EDIT_THROTTLE_MS = 1500;
const DEFAULT_RETRY_429_CAP_MS = 10_000;
const DEFAULT_RETRY_429_MAX = 3;
const DEFAULT_RETRY_AFTER_S = 1;
/** Over-long finals/notices become a .md document above this many chars (spec §3.3). */
const LONG_MESSAGE_CHAR_LIMIT = 4000;
/** Caption length for documents sent in longMessages "document" mode. */
const DOCUMENT_CAPTION_CHARS = 200;
const NON_TEXT_HINT = "Only text messages, voice/audio notes, photos and documents are supported.";

/** "yyyymmdd-hhmmss" (UTC) from unix seconds — prefix of every saved file name. */
function utcTimestamp(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(
    date.getUTCHours(),
  )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/** Keeps [A-Za-z0-9._-]; everything else becomes "_"; never empty (falls back to "file"). */
function sanitiseFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "file";
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > 500 ? message.slice(-500) : message;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

/** Escapes the three characters HTML parse_mode treats as markup. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Escaped chunks that each stay under the Telegram hard limit even for
 * markup-heavy text (escaping `&`, `<`, `>` can triple a chunk's length).
 */
function escapeChunks(text: string): string[] {
  const out: string[] = [];
  const visit = (raw: string, limit: number): void => {
    const html = escapeHtml(raw);
    if (html.length <= TELEGRAM_HARD_LIMIT || raw.length <= 1) {
      out.push(html);
      return;
    }
    for (const part of splitMessage(raw, limit)) visit(part, Math.max(1, Math.floor(limit / 2)));
  };
  visit(text, DEFAULT_CHUNK_LIMIT);
  return out;
}

/** Strips HTML tags for the plain-text retry after a 400 parse error. */
function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

// ---------------------------------------------------------------------------
// Fence-aware splitting
// ---------------------------------------------------------------------------

/** A code fence line currently open at a cut position. */
interface OpenFence {
  char: "`" | "~";
  length: number;
}

/**
 * Recognizes a code-fence line: 3+ backticks or tildes at the (whitespace-
 * trimmed) start of a line, optionally followed by an info string.
 */
function fenceMarker(line: string): { char: "`" | "~"; length: number; info: string } | null {
  const trimmed = line.trimStart();
  const char = trimmed[0];
  if (char !== "`" && char !== "~") return null;
  let length = 0;
  while (length < trimmed.length && trimmed[length] === char) length++;
  if (length < 3) return null;
  return { char, length, info: trimmed.slice(length).trim() };
}

/**
 * Returns the fence that is still open at the end of `prefix`, treating
 * `carried` as the fence open before `prefix` began (null = none). A line
 * closes the open fence when it uses the same character, is at least as
 * long, and carries no info string; an odd number of open fences at a cut
 * means the cut would land inside a fenced code block.
 */
function openFenceAt(prefix: string, carried: OpenFence | null = null): OpenFence | null {
  let open = carried;
  for (const line of prefix.split("\n")) {
    const marker = fenceMarker(line);
    if (open !== null) {
      if (marker !== null && marker.char === open.char && marker.length >= open.length && marker.info === "") {
        open = null;
      }
    } else if (marker !== null && (marker.char === "~" || !marker.info.includes("`"))) {
      open = { char: marker.char, length: marker.length };
    }
  }
  return open;
}

/** Picks the best cut position at or before `limit`: paragraph, then line, then hard. */
function findCut(text: string, limit: number): number {
  const minCut = Math.floor(limit / 2);
  let cut = text.lastIndexOf("\n\n", limit);
  if (cut < minCut) cut = text.lastIndexOf("\n", limit);
  if (cut < minCut) cut = limit;
  return cut;
}

/**
 * Splits text under the Telegram hard limit (4096 chars) into chunks of at
 * most `limit` chars, preferring paragraph (\n\n) then line (\n) boundaries
 * and falling back to a hard cut for over-long lines. Fence-aware: when a
 * cut would land inside a ``` or ~~~ fenced code block, the chunk is closed
 * with a matching fence line and the next chunk reopens it, so every chunk
 * carries a balanced fence count and no chunk ever exceeds `limit`.
 */
export function splitMessage(text: string, limit: number = DEFAULT_CHUNK_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  // Fence carried across the previous cut: the next chunk must reopen it.
  let carried: OpenFence | null = null;
  const carryLen = (): number => (carried !== null ? carried.length + 1 : 0);
  while (rest.length + carryLen() > limit) {
    const budget = Math.max(1, limit - carryLen());
    let cut = findCut(rest, budget);
    // A cut inside an open fenced block needs room for the closing fence
    // line at the end of this chunk; move the cut back until it fits.
    let fence = openFenceAt(rest.slice(0, cut), carried);
    while (fence !== null && cut + fence.length + 1 > budget) {
      const reduced = findCut(rest, Math.max(1, budget - fence.length - 1));
      if (reduced >= cut) break; // cannot move the cut further back
      cut = reduced;
      fence = openFenceAt(rest.slice(0, cut), carried);
    }
    let chunk = carried !== null ? `${carried.char.repeat(carried.length)}\n` : "";
    chunk += rest.slice(0, cut);
    if (fence !== null) chunk += `\n${fence.char.repeat(fence.length)}`;
    chunks.push(chunk);
    carried = fence;
    rest = rest.slice(cut).replace(/^[^\S\n]*\n+/, "");
  }
  if (rest.length > 0) {
    chunks.push(carried !== null ? `${carried.char.repeat(carried.length)}\n${rest}` : rest);
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TelegramChannelDeps {
  /** Caller creates the Bot (tests inject one whose api uses a mock transport). */
  bot: Bot;
  orchestrator: HubOrchestrator;
  db: Database;
  /** Secret values redacted from every outbound text; bot.token is added internally. */
  secrets: string[];
  /** Empty array = nobody is allowed (safe default). */
  allowedUserIds: number[];
  /** Owner chat for proactive sends; when absent it is learned and persisted. */
  chatId?: number;
  /** Called after a Telegram reply unblocks a task. */
  wakeDispatcher?: () => void;
  /** Throttle for streaming preview edits; default 1500 ms. */
  editThrottleMs?: number;
  /** Backoff sleep for 429 retries; injectable in tests. Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Upper bound for a 429 retry_after backoff; default 10_000 ms. */
  retry429CapMs?: number;
  /** Retries per Bot API call after a 429; default 3. */
  retry429Max?: number;
  /** Default: console.error. */
  log?: (message: string) => void;
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Outbound attachment cap (spec §3.3); default 20 MB. */
  maxAttachmentBytes?: number;
  /** Inbound download cap (spec §3.4); default 20 MB. */
  maxInboundBytes?: number;
  /** Over-long finals/notices: chunked text or a single .md document (spec §3.3). */
  longMessages?: "chunk" | "document";
  /** Where inbound files are saved (spec §3.4); default `<home>/inbox`. */
  inboxDir?: string;
  /** Optional local STT transcriber for inbound Telegram voice/audio notes (v0.9.1). */
  transcribeVoice?: (
    filePath: string,
  ) => Promise<{ ok: true; text: string; backend: string } | { ok: false; error: string; hint?: string }>;
}

interface ActiveTurn {
  turnId: number;
  text: string;
  previewMessageId: number | null;
  lastSentText: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  dirty: boolean;
  /** Assistant/system messages that arrived mid-turn, with their files. */
  trailing: Array<{ text: string; files: string[] }>;
  ending: boolean;
  /** Set on turn_completed/turn_error: pending queued edits are dropped. */
  ended: boolean;
}

interface PromptMessageRef {
  chatId: number;
  messageId: number;
  /** The HTML text currently shown in the prompt message. */
  text: string;
  /** Set once a resolution line was (or is being) applied to the prompt. */
  resolved: boolean;
}

// ---------------------------------------------------------------------------
// TelegramChannel
// ---------------------------------------------------------------------------

export class TelegramChannel {
  private readonly bot: Bot;
  private readonly deps: TelegramChannelDeps;
  private readonly db: Database;
  private secrets: string[];
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly editThrottleMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retry429CapMs: number;
  private readonly retry429Max: number;
  private readonly maxAttachmentBytes: number;
  private readonly maxInboundBytes: number;
  private readonly longMessages: "chunk" | "document";
  private readonly inboxDir: string;
  private readonly promptMessages = new Map<string, PromptMessageRef>();

  private activeTurn: ActiveTurn | null = null;
  private knownChatId: number | null = null;
  private warnedNoChatId = false;
  private running = false;
  private unsubscribe: (() => void) | null = null;
  private queueTail: Promise<unknown> = Promise.resolve();

  constructor(deps: TelegramChannelDeps) {
    this.deps = deps;
    this.bot = deps.bot;
    this.db = deps.db;
    this.secrets = [...deps.secrets, deps.bot.token];
    this.log = deps.log ?? ((message) => console.error(`${new Date().toISOString()} ${message}`));
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.editThrottleMs = deps.editThrottleMs ?? DEFAULT_EDIT_THROTTLE_MS;
    this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retry429CapMs = deps.retry429CapMs ?? DEFAULT_RETRY_429_CAP_MS;
    this.retry429Max = deps.retry429Max ?? DEFAULT_RETRY_429_MAX;
    this.maxAttachmentBytes = deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxInboundBytes = deps.maxInboundBytes ?? DEFAULT_MAX_INBOUND_BYTES;
    this.longMessages = deps.longMessages ?? "chunk";
    this.inboxDir = deps.inboxDir ?? path.join(defaultHomeDir(), "inbox");
    // Middleware errors must never stop polling, even before start().
    this.bot.catch((err) => this.log(`telegram middleware error: ${describeError(err.error)}`));
    this.ensureSubscribed();
    this.registerHandlers();
  }

  get isRunning(): boolean {
    return this.running;
  }

  isAllowed(userId: number | undefined): boolean {
    if (userId === undefined) return false;
    return this.deps.allowedUserIds.includes(userId);
  }

  /** Updates the live secret list used to redact outbound/logged messages. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets, this.bot.token];
  }

  // ------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.ensureSubscribed();
    let started = false;
    await new Promise<void>((resolve, reject) => {
      const polling = this.bot.start({
        onStart: () => {
          started = true;
          resolve();
        },
      });
      void polling.catch((err: unknown) => {
        this.running = false;
        if (!started) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        // A later polling failure is logged, not thrown.
        this.log(`telegram polling stopped: ${describeError(err)}`);
      });
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.unsubscribe !== null) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.dropActiveTurn();
    try {
      await this.bot.stop();
    } catch {
      // Swallowed: stop must never throw.
    }
  }

  /** Test/manual entry point: route one raw Telegram update through the bot. */
  async handleIncomingUpdate(update: Update): Promise<void> {
    if (!this.bot.isInited()) await this.bot.init();
    // handleUpdates is marked private in grammy's typings but is the documented
    // batch entry point; the cast keeps the call explicit and offline-safe.
    await (this.bot as unknown as { handleUpdates(updates: Update[]): Promise<void> }).handleUpdates([
      update,
    ]);
  }

  // -------------------------------------------------------------- outbound

  /**
   * Sends a proactive notice to the owner chat. Returns false when no chat id
   * is known or any chunk failed. Never throws.
   */
  async sendNotice(text: string, options?: { replyToMessageId?: number }): Promise<boolean> {
    const sent = await this.enqueue(() => this.deliverChunkedText(text, options));
    return sent === true;
  }

  /** Sends the inline-approval prompt with Approve/Deny buttons. Never throws. */
  async sendApprovalPrompt(approval: HubApprovalPending): Promise<boolean> {
    const sent = await this.enqueue(() => this.deliverApprovalPrompt(approval));
    return sent === true;
  }

  /**
   * Sends a blocked task's question to the owner chat and records a
   * `blocked_question` task event mapping the sent message back to the task.
   */
  async sendTaskQuestion(taskId: string, question: string): Promise<boolean> {
    const sent = await this.enqueue(() => this.deliverTaskQuestion(taskId, question));
    return sent === true;
  }

  // ------------------------------------------------------- promise queue

  /**
   * Serializes every sendMessage/editMessageText call so the bot never floods
   * the chat. Queue items must never throw (they log internally), so the
   * chain cannot break; failures surface as `null` results.
   */
  private enqueue<T>(fn: () => Promise<T>): Promise<T | null> {
    const run = this.queueTail.then(fn, fn).catch((err: unknown) => {
      this.log(`telegram queue task failed: ${describeError(err)}`);
      return null;
    });
    this.queueTail = run;
    return run;
  }

  /** Runs a turn-scoped API call only if the turn is still active when it dequeues. */
  private enqueueTurnApi<T>(turn: ActiveTurn, fn: () => Promise<T>): Promise<T | null> {
    return this.enqueue(async () => {
      if (turn.ended) return null;
      return await fn();
    });
  }

  // ----------------------------------------------------------- API wrappers

  /**
   * Runs a Bot API call, retrying 429 responses with the retry_after backoff
   * (capped at retry429CapMs) up to retry429Max times. Anything else, and
   * the 429 seen after the final retry, propagate to the caller.
   */
  private async callWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= this.retry429Max || !(err instanceof GrammyError) || err.error_code !== 429) {
          throw err;
        }
        await this.sleep(this.retryAfterMs(err));
      }
    }
  }

  /** Backoff in ms for a 429 GrammyError; retry_after defaults to 1s when missing or non-numeric. */
  private retryAfterMs(err: GrammyError): number {
    const raw = err.parameters?.retry_after;
    const seconds = typeof raw === "number" ? raw : Number(raw);
    const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_S * 1000;
    return Math.min(ms, this.retry429CapMs);
  }

  private async apiSendMessage(
    chatId: number,
    html: string,
    extra?: { replyToMessageId?: number; replyMarkup?: InlineKeyboard },
  ): Promise<number | null> {
    try {
      const message = await this.callWithRetry(() =>
        this.bot.api.sendMessage(chatId, html, {
          parse_mode: "HTML",
          ...(extra?.replyToMessageId !== undefined ? { reply_to_message_id: extra.replyToMessageId } : {}),
          ...(extra?.replyMarkup !== undefined ? { reply_markup: extra.replyMarkup } : {}),
        }),
      );
      return message.message_id;
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400) {
        // Retry ONCE as plain text with tags stripped.
        try {
          const message = await this.callWithRetry(() =>
            this.bot.api.sendMessage(
              chatId,
              stripTags(html),
              extra?.replyMarkup !== undefined ? { reply_markup: extra.replyMarkup } : undefined,
            ),
          );
          return message.message_id;
        } catch (retryErr) {
          this.log(`telegram sendMessage failed: ${describeError(retryErr)}`);
          return null;
        }
      }
      this.log(`telegram sendMessage failed: ${describeError(err)}`);
      return null;
    }
  }

  private async apiEditMessageText(chatId: number, messageId: number, html: string): Promise<boolean> {
    try {
      await this.callWithRetry(() =>
        this.bot.api.editMessageText(chatId, messageId, html, { parse_mode: "HTML" }),
      );
      return true;
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400) {
        // The message already shows the desired text: treat it as success
        // (no plain-text retry, no log).
        if (err.description.includes("message is not modified")) return true;
        try {
          await this.callWithRetry(() => this.bot.api.editMessageText(chatId, messageId, stripTags(html)));
          return true;
        } catch (retryErr) {
          this.log(`telegram editMessageText failed: ${describeError(retryErr)}`);
          return false;
        }
      }
      this.log(`telegram editMessageText failed: ${describeError(err)}`);
      return false;
    }
  }

  // ----------------------------------------------------------- deliveries

  /**
   * Sends files inside the queue (spec §3.3): image extensions → sendPhoto,
   * everything else → sendDocument. A missing, oversized, unreadable or
   * rejected file produces one ⚠️ notice line; collected notices are sent as
   * ONE text message after the files. Never throws.
   */
  private async deliverFiles(chatId: number, files: readonly string[]): Promise<void> {
    const notices: string[] = [];
    for (const filePath of files) {
      const base = path.basename(filePath);
      const check = checkDeliverableFile(filePath, this.maxAttachmentBytes);
      if (!check.ok) {
        notices.push(`⚠️ attachment not sent: ${base} (${check.reason})`);
        continue;
      }
      try {
        // InputFile from a path already carries the basename as filename.
        const file = new InputFile(filePath);
        if (isImagePath(filePath)) {
          await this.callWithRetry(() => this.bot.api.sendPhoto(chatId, file));
        } else {
          await this.callWithRetry(() => this.bot.api.sendDocument(chatId, file));
        }
      } catch (err) {
        notices.push(`⚠️ attachment not sent: ${base} (${describeError(err)})`);
      }
    }
    if (notices.length > 0) await this.deliverChunkedText(notices.join("\n"));
  }

  /**
   * longMessages "document" (spec §3.3): writes the redacted plain text to a
   * temp .md under `<home>/tmp/` and sends it as one document with a short
   * caption. The temp file is removed even when the send fails. Never throws.
   */
  private async deliverAsMarkdownDocument(chatId: number, plain: string): Promise<boolean> {
    const tmpDir = path.join(path.dirname(this.inboxDir), "tmp");
    const name = `${utcTimestamp(this.now())}-${Math.random().toString(16).slice(2, 10)}.md`;
    const tempPath = path.join(tmpDir, name);
    try {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(tempPath, plain, { mode: 0o600 });
      const bytes = readFileSync(tempPath);
      await this.callWithRetry(() =>
        this.bot.api.sendDocument(chatId, new InputFile(bytes, name), {
          caption: truncate(plain, DOCUMENT_CAPTION_CHARS),
        }),
      );
      return true;
    } catch (err) {
      this.log(`telegram document delivery failed: ${describeError(err)}`);
      return false;
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  /**
   * Redacts, splits and sends text chunk-by-chunk (inside the queue only).
   * In longMessages "document" mode an over-long final/notice becomes a single
   * .md document instead (spec §3.3); approval prompts and task questions
   * never go through here, so they always keep splitMessage chunking.
   */
  private logNoChatIdOnce(): void {
    if (this.warnedNoChatId) return;
    this.warnedNoChatId = true;
    this.log(
      "telegram: no chat id bound yet; send /start to your bot to receive notifications (suppressing repeat drop warnings until bound)",
    );
  }

  private async deliverChunkedText(
    text: string,
    options?: { replyToMessageId?: number },
  ): Promise<boolean> {
    const chatId = this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return false;
    }
    const safe = redactSecrets(text, this.secrets);
    if (this.longMessages === "document" && escapeHtml(safe).length > LONG_MESSAGE_CHAR_LIMIT) {
      return await this.deliverAsMarkdownDocument(chatId, safe);
    }
    const chunks = escapeChunks(safe);
    let allSent = true;
    for (let i = 0; i < chunks.length; i++) {
      const html = chunks[i] as string;
      const extra = i === 0 && options?.replyToMessageId !== undefined
        ? { replyToMessageId: options.replyToMessageId }
        : undefined;
      const sent = await this.apiSendMessage(chatId, html, extra);
      if (sent === null) allSent = false;
    }
    return allSent;
  }

  private async deliverApprovalPrompt(approval: HubApprovalPending): Promise<boolean> {
    const chatId = this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return false;
    }
    const id = approval.approvalId;
    const safeTitle = redactSecrets(approval.title, this.secrets);
    const safePreview = redactSecrets(approval.preview, this.secrets);
    const scopeLine = approval.taskId === null ? "Scope: hub turn" : `Scope: task ${escapeHtml(approval.taskId)}`;
    const escapedPreview = escapeHtml(truncate(safePreview, APPROVAL_PREVIEW_CHARS));
    // Keep the whole prompt under one chunk so no split can cut an entity/tag.
    const preview = escapedPreview.length > APPROVAL_PREVIEW_CHARS
      ? `${escapedPreview.slice(0, APPROVAL_PREVIEW_CHARS - 1)}…`
      : escapedPreview;
    const lines = [
      "🔐 Approval required",
      scopeLine,
      `Tool: ${escapeHtml(safeTitle)}`,
    ];
    if (approval.reason) {
      lines.push(`Reason: ${escapeHtml(redactSecrets(approval.reason, this.secrets))}`);
    }
    if (approval.suggestedRule) {
      lines.push(`Rule: ${escapeHtml(redactSecrets(formatPermissionRuleLabel(approval.suggestedRule), this.secrets))}`);
    }
    lines.push(`<pre><code>${preview}</code></pre>`);
    lines.push(`ID: ${escapeHtml(id)} · Terminal: /approve ${escapeHtml(id)} | /deny ${escapeHtml(id)}`);
    const text = lines.join("\n");
    const keyboard = approval.suggestedRule
      ? new InlineKeyboard()
          .text("✅ Once", `approve_once:${id}`)
          .text("🔁 Session", `approve_session:${id}`)
          .row()
          .text("💾 Always", `approve_always:${id}`)
          .text("❌ Deny", `deny:${id}`)
      : new InlineKeyboard()
          .text("✅ Approve once", `approve:${id}`)
          .text("❌ Deny", `deny:${id}`);
    const chunks = splitMessage(text);
    let lastMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const sent = await this.apiSendMessage(chatId, chunks[i] as string, {
        replyMarkup: isLast ? keyboard : undefined,
      });
      if (sent === null) return false;
      lastMessageId = sent;
    }
    this.promptMessages.set(id, { chatId, messageId: lastMessageId as number, text, resolved: false });
    return true;
  }

  private async deliverTaskQuestion(taskId: string, question: string): Promise<boolean> {
    const chatId = this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return false;
    }
    const safe = redactSecrets(`❓ Task ${taskId} is blocked\n\n${question}`, this.secrets);
    let lastMessageId: number | null = null;
    for (const chunk of escapeChunks(safe)) {
      const sent = await this.apiSendMessage(chatId, chunk);
      if (sent === null) return false;
      lastMessageId = sent;
    }
    // Record the question message so replies to it can be routed back to the task.
    insertTaskEvent(this.db, taskId, BLOCKED_QUESTION_EVENT, { chatId, messageId: lastMessageId }, this.now());
    return true;
  }

  /** Appends a status line to a stored prompt message, optionally dropping the keyboard. */
  private async editPromptMessage(
    approvalId: string,
    appendText: string,
    options?: { skipIfResolved?: boolean },
  ): Promise<void> {
    const stored = this.promptMessages.get(approvalId);
    if (stored === undefined) return;
    if (options?.skipIfResolved && stored.resolved) return;
    stored.resolved = true;
    const newText = stored.text + escapeHtml(appendText);
    // Omitting reply_markup removes the inline keyboard.
    const edited = await this.apiEditMessageText(stored.chatId, stored.messageId, newText);
    if (edited) stored.text = newText;
  }

  // ------------------------------------------------------------ handlers

  private registerHandlers(): void {
    this.bot.on("message", (ctx) => this.handleMessageContext(ctx));
    this.bot.on("callback_query:data", (ctx) => this.handleCallbackContext(ctx));
  }

  private async handleMessageContext(ctx: Context): Promise<void> {
    try {
      // 1. Allowlist: zero API and zero orchestrator calls for strangers.
      if (!this.isAllowed(ctx.from?.id)) return;

      // 2. Learn the owner chat id from the first allowlisted message.
      const chatId = ctx.chat?.id;
      if (chatId !== undefined) this.maybeLearnChatId(chatId);

      const message = ctx.message;
      const text = message?.text;
      // 3a. Voice notes & audio files are transcribed locally and routed like text (v0.9.1).
      if (message !== undefined && (message.voice !== undefined || message.audio !== undefined)) {
        await this.handleVoiceMessageContext(ctx, message);
        return;
      }

      // 3b. Photos and documents are downloaded to inbox/ and handed to the
      //     hub with their metadata (spec §3.4).
      if (message !== undefined && (message.photo !== undefined || message.document !== undefined)) {
        await this.handleMediaMessageContext(ctx, message);
        return;
      }

      // 4. Non-text messages.
      if (text === undefined || text.length === 0) {
        await ctx.reply(redactSecrets(NON_TEXT_HINT, this.secrets));
        return;
      }

      await this.routeIncomingText(ctx, message, text);
    } catch (err) {
      this.log(redactSecrets(`telegram message handler error: ${describeError(err)}`, this.secrets));
    }
  }

  /** Routes a text message (or transcribed voice note) through command, reply-to-blocked, or chat. */
  private async routeIncomingText(ctx: Context, message: Message | undefined, text: string): Promise<void> {
    const chatId = ctx.chat?.id;
    // 5. Commands first: they never unblock tasks.
    const commandMatch = /^\/([A-Za-z_]+)(?:@(\S+))?/.exec(text);
    if (commandMatch !== null) {
      const name = commandMatch[1] as string;
      const target = commandMatch[2];
      if (target !== undefined) {
        const username = this.bot.botInfo?.username;
        if (username === undefined || target.toLowerCase() !== username.toLowerCase()) return;
      }
      const normalized = `/${name}${text.slice(commandMatch[0].length)}`;
      await this.deps.orchestrator.handleUserMessage("telegram", normalized);
      return;
    }

    // 6. Reply-to-blocked routing: match the replied-to message against
    //    recorded question messages (newest first).
    const reply = message?.reply_to_message;
    if (reply !== undefined && chatId !== undefined) {
      const taskId = this.findQuestionTask(chatId, reply.message_id);
      if (taskId !== null) {
        const task = getTask(this.db, taskId);
        if (task !== null && task.status === "blocked") {
          unblockTask(this.db, taskId, text, "telegram", this.now());
          this.deps.wakeDispatcher?.();
          await ctx.reply(redactSecrets(`✅ Task ${taskId} unblocked`, this.secrets));
          void this.enqueue(async () => {
            const html = escapeHtml(`${reply.text ?? "❓ Task question"}\n\n✅ Answered from Telegram`);
            await this.apiEditMessageText(chatId, reply.message_id, html);
          });
          return;
        }
        const status = task?.status ?? "unknown";
        await ctx.reply(redactSecrets(`Task ${taskId} is ${status}; the reply was ignored.`, this.secrets));
        return;
      }
    }

    // 7. Normal chat message through the hub orchestrator.
    await this.deps.orchestrator.handleUserMessage("telegram", text);
  }

  /** Downloads a Telegram voice/audio message, transcribes it locally, and routes the text. */
  private async handleVoiceMessageContext(ctx: Context, message: Message): Promise<void> {
    const voice = message.voice;
    const audio = message.audio;
    const fileId = voice?.file_id ?? audio?.file_id;
    const rawName = audio?.file_name ?? (voice ? `voice_${fileId}.ogg` : `audio_${fileId}.mp3`);
    if (!fileId) {
      await ctx.reply(redactSecrets(NON_TEXT_HINT, this.secrets));
      return;
    }
    if (!this.deps.transcribeVoice) {
      await ctx.reply(
        redactSecrets(
          "⚠️ Voice transcription unavailable: install `mlx-whisper` or `whisper-cpp`, or configure `voice.command`.",
          this.secrets,
        ),
      );
      return;
    }
    const declaredSize = voice?.file_size ?? audio?.file_size;
    if (typeof declaredSize === "number" && declaredSize > this.maxInboundBytes) {
      await ctx.reply(redactSecrets(this.tooLargeLine(rawName, declaredSize), this.secrets));
      return;
    }

    const tmpDir = path.join(path.dirname(this.inboxDir), "tmp");
    let tempFile = "";
    try {
      const file = await this.callWithRetry(() => this.bot.api.getFile(fileId));
      const remotePath = file.file_path ?? "";
      const response = await fetch(`https://api.telegram.org/file/bot${this.bot.token}/${remotePath}`);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength > this.maxInboundBytes) {
        await ctx.reply(redactSecrets(this.tooLargeLine(rawName, body.byteLength), this.secrets));
        return;
      }
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const ext = path.extname(remotePath || rawName).toLowerCase() || ".ogg";
      tempFile = path.join(tmpDir, `tg-voice-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`);
      writeFileSync(tempFile, body, { mode: 0o600 });

      const result = await this.deps.transcribeVoice(tempFile);
      if (!result.ok) {
        const hint = result.hint ? `\n${result.hint}` : "";
        await ctx.reply(redactSecrets(`⚠️ Voice transcription failed: ${result.error}${hint}`, this.secrets));
        return;
      }
      const transcript = result.text.trim();
      await ctx.reply(redactSecrets(`🎙 ${transcript}`, this.secrets));
      await this.routeIncomingText(ctx, message, transcript);
    } catch (err) {
      this.log(redactSecrets(`telegram voice handler error: ${describeError(err)}`, this.secrets));
      await ctx.reply(redactSecrets(`⚠️ Voice transcription failed: ${describeError(err)}`, this.secrets));
    } finally {
      if (tempFile) {
        try {
          rmSync(tempFile, { force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  /** The ⚠️ line for an inbound file that is too large to download (spec §3.4). */
  private tooLargeLine(name: string, size: number): string {
    const limit = formatBytes(this.maxInboundBytes);
    return `⚠️ ${name} is too large (${formatBytes(size)} > ${limit}); the limit is ${limit}`;
  }

  /**
   * Downloads a photo (largest size) or document via getFile + the Bot API
   * file URL, saves it under inbox/ (dir 0700, file 0600, UTC timestamp
   * prefix) and submits it with its Attachment (spec §3.4). The text is the
   * caption, or `📎 <name> (<mime>, <size>)` when there is none. Any failure
   * replies `⚠️ attachment not saved: …` and still submits a caption alone.
   */
  private async handleMediaMessageContext(ctx: Context, message: Message): Promise<void> {
    // Photo = the largest size (last element); document wins when no photo.
    const photo = message.photo !== undefined ? message.photo[message.photo.length - 1] : undefined;
    const document = message.document;
    const caption = message.caption;
    const fileId = photo?.file_id ?? document?.file_id;
    try {
      if (fileId === undefined) {
        await ctx.reply(redactSecrets(NON_TEXT_HINT, this.secrets));
        return;
      }
      const isPhoto = photo !== undefined;
      const rawName = document?.file_name ?? (isPhoto ? `photo_${fileId}` : "file");

      // Pre-check the declared document size BEFORE downloading (spec §3.4).
      const declaredSize = document?.file_size;
      if (typeof declaredSize === "number" && declaredSize > this.maxInboundBytes) {
        await ctx.reply(redactSecrets(this.tooLargeLine(rawName, declaredSize), this.secrets));
        // The message still goes through with its caption, minus the file (spec §13).
        await this.submitCaptionAlone(caption);
        return;
      }

      const file = await this.callWithRetry(() => this.bot.api.getFile(fileId));
      // The bot token never appears in a log line (this.secrets redacts it).
      const remotePath = file.file_path;
      const response = await fetch(`https://api.telegram.org/file/bot${this.bot.token}/${remotePath ?? ""}`);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.length > this.maxInboundBytes) {
        await ctx.reply(redactSecrets(this.tooLargeLine(rawName, body.length), this.secrets));
        await this.submitCaptionAlone(caption);
        return;
      }

      // Save as <inbox>/<yyyymmdd-hhmmss>-<sanitised name> (spec §3.4).
      const ext = remotePath !== undefined ? path.extname(remotePath) : "";
      let name = rawName;
      if (isPhoto && ext.length > 0 && path.extname(name) === "") name += ext;
      const savedName = sanitiseFilename(name);
      mkdirSync(this.inboxDir, { recursive: true, mode: 0o700 });
      const savedPath = path.join(this.inboxDir, `${utcTimestamp(this.now())}-${savedName}`);
      writeFileSync(savedPath, body, { mode: 0o600 });

      let attachment: Attachment =
        describeAttachment(savedPath) ?? {
          path: savedPath,
          kind: isPhoto ? "image" : "document",
          mimeType: guessMime(savedPath),
          bytes: body.length,
          name: savedName,
        };
      // An unknown extension falls back to the sender's MIME type (spec §3.4).
      if (attachment.mimeType === "application/octet-stream" && document?.mime_type !== undefined) {
        attachment = { ...attachment, mimeType: document.mime_type };
      }

      const submitted = caption ?? `📎 ${savedName} (${attachment.mimeType}, ${formatBytes(attachment.bytes)})`;
      await this.deps.orchestrator.handleUserMessage("telegram", submitted, [attachment]);
    } catch (err) {
      const base =
        document?.file_name ?? (photo !== undefined ? `photo_${photo.file_id}` : "file");
      try {
        await ctx.reply(redactSecrets(`⚠️ attachment not saved: ${base} (${describeError(err)})`, this.secrets));
      } catch (replyErr) {
        this.log(redactSecrets(`telegram media error reply failed: ${describeError(replyErr)}`, this.secrets));
      }
      await this.submitCaptionAlone(caption);
    }
  }

  /** Delivers a caption without its (rejected or failed) attachment; no-op when there is none. */
  private async submitCaptionAlone(caption: string | undefined): Promise<void> {
    if (caption !== undefined && caption.trim().length > 0) {
      await this.deps.orchestrator.handleUserMessage("telegram", caption);
    }
  }

  private async handleCallbackContext(ctx: Context): Promise<void> {
    try {
      const query = ctx.callbackQuery;
      if (query === undefined || !this.isAllowed(query.from.id)) return; // silent drop for strangers
      const data = query.data ?? "";
      const match = /^(approve_once|approve_session|approve_always|approve|deny):([A-Za-z0-9_]+)$/.exec(data);
      if (match === null) {
        await ctx.answerCallbackQuery({ text: "Unknown action" });
        return;
      }
      const action = match[1]!;
      const allow = action !== "deny";
      const scope: ApprovalScope =
        action === "approve_session"
          ? "session"
          : action === "approve_always"
            ? "always"
            : "once";
      const approvalId = match[2] as string;
      const outcome = this.deps.orchestrator.resolveApproval(approvalId, allow, "telegram", scope);
      if (outcome.ok) {
        // Mark resolved synchronously BEFORE awaiting answerCallbackQuery so a
        // rapid second click cannot interleave and enqueue "(already resolved)".
        const stored = this.promptMessages.get(approvalId);
        if (stored !== undefined) stored.resolved = true;
        const suffix = !allow
          ? "\n\n❌ Denied via Telegram"
          : scope === "session"
            ? "\n\n🔁 Allowed for session via Telegram"
            : scope === "always"
              ? "\n\n💾 Always allowed via Telegram"
              : "\n\n✅ Approved via Telegram";
        void this.enqueue(() => this.editPromptMessage(approvalId, suffix));
        const answerText = !allow
          ? "❌ Denied"
          : scope === "session"
            ? "🔁 Allowed for session"
            : scope === "always"
              ? "💾 Always allowed"
              : "✅ Approved";
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: answerText }));
      } else if (outcome.reason === "already_resolved") {
        // Claim resolution synchronously before awaiting answerCallbackQuery so
        // concurrent "already resolved" clicks only annotate the prompt once.
        const stored = this.promptMessages.get(approvalId);
        const alreadyClaimed = stored !== undefined && stored.resolved;
        if (stored !== undefined) stored.resolved = true;
        if (!alreadyClaimed) {
          void this.enqueue(() =>
            this.editPromptMessage(approvalId, "\n\n(already resolved)", {
              skipIfResolved: stored === undefined,
            }),
          );
        }
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: "Already resolved elsewhere" }));
      } else {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: "Unknown approval id" }));
      }
    } catch (err) {
      this.log(`telegram callback handler error: ${describeError(err)}`);
      try {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: "Error" }));
      } catch {
        // Best-effort answer only.
      }
    }
  }

  // ------------------------------------------------------- chat id handling

  private resolveChatId(): number | null {
    if (this.deps.chatId !== undefined) return this.deps.chatId;
    if (this.knownChatId !== null) return this.knownChatId;
    const stored = getHubState(this.db, CHAT_ID_STATE_KEY);
    if (stored !== null) {
      const parsed = Number.parseInt(stored, 10);
      if (Number.isInteger(parsed)) {
        this.knownChatId = parsed;
        return parsed;
      }
    }
    return null;
  }

  private maybeLearnChatId(chatId: number): void {
    if (this.resolveChatId() !== null) return;
    this.knownChatId = chatId;
    this.warnedNoChatId = false;
    setHubState(this.db, CHAT_ID_STATE_KEY, String(chatId));
  }

  /** Finds the task whose question message (chatId, messageId) this reply answers. */
  private findQuestionTask(chatId: number, messageId: number): string | null {
    const rows = this.db
      .query<{ task_id: string; payload_json: string }, [string]>(
        "SELECT task_id, payload_json FROM task_events WHERE kind = ? ORDER BY id DESC",
      )
      .all(BLOCKED_QUESTION_EVENT);
    for (const row of rows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json) as unknown;
      } catch {
        continue;
      }
      if (payload !== null && typeof payload === "object") {
        const candidate = payload as { chatId?: unknown; messageId?: unknown };
        if (candidate.chatId === chatId && candidate.messageId === messageId) return row.task_id;
      }
    }
    return null;
  }

  // ------------------------------------------------- orchestrator events

  private ensureSubscribed(): void {
    if (this.unsubscribe !== null) return;
    this.unsubscribe = this.deps.orchestrator.subscribe(
      (event) => this.handleHubEvent(event),
      { source: "telegram" },
    );
  }

  private dropActiveTurn(): void {
    const turn = this.activeTurn;
    if (turn !== null) {
      turn.ended = true; // queued turn-scoped API calls become no-ops
      if (turn.timer !== null) clearTimeout(turn.timer);
    }
    this.activeTurn = null;
  }

  /**
   * Synchronous hub-event handler: state mutations happen inline; only the
   * API calls go through the promise queue. Never throws.
   */
  private handleHubEvent(event: HubEvent): void {
    try {
      switch (event.type) {
        case "message": {
          const files = event.files ?? [];
          if (event.message.role === "user") {
            // Only cli-originated user messages arrive (no telegram echo);
            // files ride in the same queue task, after the text.
            const text = `💬 ${event.message.content}`;
            const chatId = this.resolveChatId();
            if (files.length === 0 || chatId === null) {
              void this.sendNotice(text);
            } else {
              void this.enqueue(async () => {
                await this.deliverChunkedText(text);
                await this.deliverFiles(chatId, files);
              });
            }
          } else if (this.activeTurn !== null) {
            this.activeTurn.trailing.push({ text: event.message.content, files });
          } else {
            const chatId = this.resolveChatId();
            if (files.length === 0 || chatId === null) {
              void this.sendNotice(event.message.content);
            } else {
              void this.enqueue(async () => {
                await this.deliverChunkedText(event.message.content);
                await this.deliverFiles(chatId, files);
              });
            }
          }
          break;
        }
        case "turn_started": {
          this.dropActiveTurn();
          this.activeTurn = {
            turnId: event.turnId,
            text: "",
            previewMessageId: null,
            lastSentText: null,
            timer: null,
            flushing: false,
            dirty: false,
            trailing: [],
            ending: false,
            ended: false,
          };
          break;
        }
        case "turn_text_delta": {
          const turn = this.activeTurn;
          if (turn === null || turn.turnId !== event.turnId || turn.ended) break;
          turn.text += event.text;
          turn.dirty = true;
          this.scheduleFlush(turn);
          break;
        }
        case "turn_completed": {
          const turn = this.activeTurn;
          if (turn === null || turn.turnId !== event.turnId) break;
          turn.ended = true;
          if (turn.timer !== null) {
            clearTimeout(turn.timer);
            turn.timer = null;
          }
          this.activeTurn = null;
          void this.enqueue(async () => {
            await this.deliverTurnFinal(turn, event);
            // Files ride in the SAME queued task, right after the text
            // (spec §3.3: send order text → files).
            const files = event.files ?? [];
            if (files.length > 0) {
              const chatId = this.resolveChatId();
              if (chatId !== null) await this.deliverFiles(chatId, files);
            }
          });
          break;
        }
        case "turn_error": {
          const turn = this.activeTurn;
          if (turn === null || turn.turnId !== event.turnId) break;
          turn.ended = true;
          turn.ending = true;
          if (turn.timer !== null) {
            clearTimeout(turn.timer);
            turn.timer = null;
          }
          // The orchestrator posts the system failure message synchronously
          // right after emitting turn_error; deferring via queueMicrotask
          // lets that message land in `trailing` first.
          queueMicrotask(() => {
            if (this.activeTurn === turn) this.activeTurn = null;
            void this.enqueue(() => this.deliverTurnError(turn, event.message));
          });
          break;
        }
        case "approval_needed": {
          void this.sendApprovalPrompt(event.approval);
          break;
        }
        default:
          // stopped / session_reset / session_reaped / usage: their
          // user-facing text arrives as assistant `message` events.
          break;
      }
    } catch (err) {
      this.log(`telegram hub event error: ${describeError(err)}`);
    }
  }

  // -------------------------------------------------------- turn previews

  private scheduleFlush(turn: ActiveTurn): void {
    if (turn.timer !== null) return;
    const timer = setTimeout(() => {
      turn.timer = null;
      void this.flushTurnPreview(turn);
    }, this.editThrottleMs);
    timer.unref?.();
    turn.timer = timer;
  }

  private async flushTurnPreview(turn: ActiveTurn): Promise<void> {
    if (this.activeTurn !== turn || turn.ended) return;
    if (turn.flushing) {
      // Never run two flushes concurrently; re-schedule once.
      if (turn.timer === null) this.scheduleFlush(turn);
      return;
    }
    if (!turn.dirty) return;
    turn.flushing = true;
    turn.dirty = false;
    try {
      const previewRaw = redactSecrets(turn.text, this.secrets);
      const preview =
        previewRaw.length > PREVIEW_TAIL_CHARS ? `…\n${previewRaw.slice(-PREVIEW_TAIL_CHARS)}` : previewRaw;
      const html = escapeHtml(preview);
      const chatId = this.resolveChatId();
      if (chatId === null) return;
      if (turn.previewMessageId === null) {
        await this.enqueueTurnApi(turn, async () => {
          const sent = await this.apiSendMessage(chatId, html);
          if (sent === null) {
            turn.dirty = true;
          } else {
            turn.previewMessageId = sent;
            turn.lastSentText = html;
          }
        });
      } else if (html !== turn.lastSentText) {
        const messageId = turn.previewMessageId;
        await this.enqueueTurnApi(turn, async () => {
          const edited = await this.apiEditMessageText(chatId, messageId, html);
          if (edited) turn.lastSentText = html;
          else turn.dirty = true;
        });
      }
    } finally {
      turn.flushing = false;
    }
    if (this.activeTurn === turn && !turn.ended && turn.dirty && turn.timer === null) {
      this.scheduleFlush(turn);
    }
  }

  private async deliverTurnFinal(
    turn: ActiveTurn,
    event: Extract<HubEvent, { type: "turn_completed" }>,
  ): Promise<void> {
    const final = event.text.length > 0 ? event.text : turn.text;
    const suffix = event.cancelled ? "\n\n⏹ stopped" : "";
    // Trailing entries equal to the final text are dropped: the orchestrator
    // emits the final text as an assistant message right before completion,
    // and turn_completed.files carries the same files. Other entries deliver
    // their files right after their text.
    for (const entry of turn.trailing) {
      if (entry.text === final) continue;
      await this.deliverChunkedText(entry.text);
      if (entry.files.length > 0) {
        const chatId = this.resolveChatId();
        if (chatId !== null) await this.deliverFiles(chatId, entry.files);
      }
    }
    const chatId = this.resolveChatId();
    if (turn.previewMessageId !== null && chatId !== null) {
      const plain = redactSecrets(final, this.secrets) + suffix;
      // longMessages "document" (spec §3.3) applies to previewed finals too:
      // the preview shrinks to the document caption and the full text goes out
      // as one .md document. When the edit fails the preview keeps its opening
      // and the final falls through to the chunked path below.
      if (this.longMessages === "document" && escapeHtml(plain).length > LONG_MESSAGE_CHAR_LIMIT) {
        const captionHtml = escapeHtml(truncate(plain, DOCUMENT_CAPTION_CHARS));
        if (captionHtml !== turn.lastSentText) {
          const messageId = turn.previewMessageId;
          if (await this.apiEditMessageText(chatId, messageId, captionHtml)) turn.lastSentText = captionHtml;
        }
        if (turn.lastSentText === captionHtml) {
          // A refused document falls through to the chunked path below, which
          // restores the preview to the first chunk and sends the rest: the
          // final is never reduced to its caption.
          if (await this.deliverAsMarkdownDocument(chatId, plain)) return;
        }
      }
      // Long finals: the preview shows the first chunk, the rest is sent as
      // follow-up messages (Telegram rejects edits above 4096 chars).
      const chunks = escapeChunks(plain);
      const first = chunks[0] ?? "";
      if (first !== turn.lastSentText) {
        await this.apiEditMessageText(chatId, turn.previewMessageId, first);
      }
      for (const extra of chunks.slice(1)) await this.apiSendMessage(chatId, extra);
      return;
    }
    const text = final.length > 0 ? redactSecrets(final, this.secrets) + suffix : suffix.length > 0 ? "⏹ stopped" : "";
    if (text.length > 0) await this.deliverChunkedText(text);
  }

  private async deliverTurnError(turn: ActiveTurn, message: string): Promise<void> {
    const text = turn.trailing.length > 0
      ? turn.trailing.map((entry) => entry.text).join("\n\n")
      : `⚠️ ${message}`;
    const chatId = this.resolveChatId();
    if (turn.previewMessageId !== null && chatId !== null) {
      const chunks = escapeChunks(redactSecrets(text, this.secrets));
      const first = chunks[0] ?? "";
      if (first !== turn.lastSentText) {
        await this.apiEditMessageText(chatId, turn.previewMessageId, first);
      }
      for (const extra of chunks.slice(1)) await this.apiSendMessage(chatId, extra);
      return;
    }
    await this.deliverChunkedText(text);
  }
}
