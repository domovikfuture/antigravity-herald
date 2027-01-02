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
import type { InlineKeyboardMarkup, Message, Update } from "grammy/types";
import type { Database } from "bun:sqlite";
import { defaultHomeDir, type TelegramLanguage, type TelegramVerbosity } from "../config";
import { formatTemplate, getTelegramStrings, type TelegramStrings } from "./telegram-i18n";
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
import {
  computeTaskMetrics,
  getTask,
  getWaveSummary,
  insertTaskEvent,
  isValidHttpUrl,
  listTaskAttempts,
  listTaskEvents,
  listWaves,
  retryTask,
  unblockTask,
  type TaskRecord,
  type TaskStatus,
  type WaveSummary,
} from "../kanban/state";
import type { TaskActivityEvent } from "../kanban/worker";
import { formatTaskMarkdownReport, formatWaveMarkdownReport } from "../kanban/report";
import type { TaskDiffSnapshot } from "../kanban/worktree";
import { formatPermissionRuleLabel, formatSmartCommandPreview, type ApprovalScope } from "../acp/permissions";
import type { HubApprovalPending, HubEvent, HubOrchestrator, HubUpdateOutcome } from "../hub/orchestrator";
import type { UpdateCheckResult } from "../update-check";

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
const COMPACT_APPROVAL_PREVIEW_CHARS = 300;
const COMPACT_SUMMARY_CHARS = 320;
const EXECUTIVE_SUMMARY_MAX_LINES = 3;
/** Full report / wave report becomes a .md document above this many chars. */
const REPORT_DOCUMENT_THRESHOLD = 3500;
const DEFAULT_EDIT_THROTTLE_MS = 1500;
const DEFAULT_PROGRESS_THROTTLE_MS = 30_000;
const DEFAULT_TYPING_INTERVAL_MS = 4000;
const DEFAULT_RETRY_429_CAP_MS = 10_000;
const DEFAULT_RETRY_429_MAX = 3;
const DEFAULT_RETRY_AFTER_S = 1;
/** Over-long finals/notices become a .md document above this many chars (spec §3.3). */
const LONG_MESSAGE_CHAR_LIMIT = 4000;
/** Caption length for documents sent in longMessages "document" mode. */
const DOCUMENT_CAPTION_CHARS = 200;
/** Upper bound on tracked approval prompt messages kept in memory for external cleanup. */
const MAX_TRACKED_PROMPT_MESSAGES = 500;
/** Upper bound on tracked live progress cards kept in memory (e.g. long-blocked tasks). */
const MAX_TRACKED_PROGRESS_CARDS = 100;
/** Max per-task rows shown in full on a wave progress card before collapsing to an icon strip. */
const MAX_WAVE_DETAIL_TASKS = 12;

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

/** Escapes an HTML attribute value (used for validated `<a href="...">` URLs). */
function escapeHtmlAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;");
}

/** Finds a closing Markdown delimiter on the same line, skipping over inline code spans. */
function findClosingDelimiter(
  line: string,
  from: number,
  delim: string,
  opts?: { wordBoundaryEnd?: boolean; disallowDouble?: boolean },
): number {
  let j = from;
  while (j < line.length) {
    if (line[j] === "`") {
      let ticks = 0;
      while (j + ticks < line.length && line[j + ticks] === "`") ticks++;
      let k = j + ticks;
      let closed = -1;
      while (k < line.length) {
        if (line[k] === "`") {
          let run = 0;
          while (k + run < line.length && line[k + run] === "`") run++;
          if (run === ticks) {
            closed = k + run;
            break;
          }
          k += run;
          continue;
        }
        k++;
      }
      if (closed !== -1) {
        j = closed;
        continue;
      }
      j += ticks;
      continue;
    }
    if (line.startsWith(delim, j)) {
      if (opts?.disallowDouble && delim.length === 1 && line[j + 1] === delim) {
        j += 2;
        continue;
      }
      if (j > from && !/\s/.test(line[j - 1]!)) {
        const afterIdx = j + delim.length;
        const boundaryOk =
          !opts?.wordBoundaryEnd || afterIdx >= line.length || !/[A-Za-z0-9_]/.test(line[afterIdx]!);
        if (boundaryOk) return j;
      }
    }
    j++;
  }
  return -1;
}

/** Parses `[label](url)` starting at `start` (where `line[start] === "["`); returns null when invalid. */
function matchMarkdownLink(line: string, start: number): { label: string; url: string; end: number } | null {
  let depth = 0;
  let closeBracket = -1;
  for (let i = start; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      const closeTicks = line.indexOf("`".repeat(ticks), i + ticks);
      if (closeTicks !== -1) {
        i = closeTicks + ticks - 1;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
  }
  if (closeBracket <= start + 1 || line[closeBracket + 1] !== "(") return null;
  let parenDepth = 0;
  let closeParen = -1;
  for (let i = closeBracket + 1; i < line.length; i++) {
    const ch = line[i]!;
    if (/\s/.test(ch)) return null;
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  if (closeParen === -1) return null;
  const label = line.slice(start + 1, closeBracket);
  const url = line.slice(closeBracket + 2, closeParen);
  if (!isValidHttpUrl(url)) return null;
  return { label, url, end: closeParen + 1 };
}

interface InlineMarkdownState {
  inBold?: boolean;
  inItalic?: boolean;
  inStrike?: boolean;
}

/** Single-pass inline Markdown -> Telegram HTML formatter with strict HTML escaping. */
function formatInlineMarkdown(line: string, state: InlineMarkdownState = {}): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;

    // Inline code spans: `code` or ``code``
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      let scan = i + ticks;
      let matchIdx = -1;
      while (scan < line.length) {
        if (line[scan] === "`") {
          let run = 0;
          while (scan + run < line.length && line[scan + run] === "`") run++;
          if (run === ticks) {
            matchIdx = scan;
            break;
          }
          scan += run;
          continue;
        }
        scan++;
      }
      if (matchIdx !== -1) {
        let inner = line.slice(i + ticks, matchIdx);
        if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0) {
          inner = inner.slice(1, -1);
        }
        out += `<code>${escapeHtml(inner)}</code>`;
        i = matchIdx + ticks;
        continue;
      }
      out += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    // Markdown links: [label](https://...)
    if (ch === "[") {
      const link = matchMarkdownLink(line, i);
      if (link !== null) {
        out += `<a href="${escapeHtmlAttr(link.url)}">${formatInlineMarkdown(link.label, state)}</a>`;
        i = link.end;
        continue;
      }
    }

    // Bold + italic: ***text***
    if (line.startsWith("***", i) && i + 3 < line.length && !/\s/.test(line[i + 3]!)) {
      const close = findClosingDelimiter(line, i + 3, "***");
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 3, close), {
          ...state,
          inBold: true,
          inItalic: true,
        });
        const wrappedItalic = state.inItalic ? inner : `<i>${inner}</i>`;
        out += state.inBold ? wrappedItalic : `<b>${wrappedItalic}</b>`;
        i = close + 3;
        continue;
      }
    }

    // Bold: **text**
    if (line.startsWith("**", i) && i + 2 < line.length && !/\s/.test(line[i + 2]!)) {
      const close = findClosingDelimiter(line, i + 2, "**");
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 2, close), { ...state, inBold: true });
        out += state.inBold ? inner : `<b>${inner}</b>`;
        i = close + 2;
        continue;
      }
    }

    // Bold: __text__ (word-boundary guarded so snake_case is untouched)
    if (
      line.startsWith("__", i) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!)) &&
      i + 2 < line.length &&
      !/\s/.test(line[i + 2]!)
    ) {
      const close = findClosingDelimiter(line, i + 2, "__", { wordBoundaryEnd: true });
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 2, close), { ...state, inBold: true });
        out += state.inBold ? inner : `<b>${inner}</b>`;
        i = close + 2;
        continue;
      }
    }

    // Strikethrough: ~~text~~
    if (line.startsWith("~~", i) && i + 2 < line.length && !/\s/.test(line[i + 2]!)) {
      const close = findClosingDelimiter(line, i + 2, "~~");
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 2, close), { ...state, inStrike: true });
        out += state.inStrike ? inner : `<s>${inner}</s>`;
        i = close + 2;
        continue;
      }
    }

    // Italic: *text* (not **)
    if (ch === "*" && line[i + 1] !== "*" && i + 1 < line.length && !/\s/.test(line[i + 1]!)) {
      const close = findClosingDelimiter(line, i + 1, "*", { disallowDouble: true });
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 1, close), { ...state, inItalic: true });
        out += state.inItalic ? inner : `<i>${inner}</i>`;
        i = close + 1;
        continue;
      }
    }

    // Italic: _text_ (word-boundary guarded so identifiers like t_abc123_def never break)
    if (
      ch === "_" &&
      line[i + 1] !== "_" &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!)) &&
      i + 1 < line.length &&
      !/\s/.test(line[i + 1]!)
    ) {
      const close = findClosingDelimiter(line, i + 1, "_", { wordBoundaryEnd: true, disallowDouble: true });
      if (close !== -1) {
        const inner = formatInlineMarkdown(line.slice(i + 1, close), { ...state, inItalic: true });
        out += state.inItalic ? inner : `<i>${inner}</i>`;
        i = close + 1;
        continue;
      }
    }

    out += escapeHtml(ch);
    i++;
  }
  return out;
}

/**
 * Converts standard Markdown (**bold**, *italic*, `code`, fenced code blocks,
 * headings `###` -> bold, bullet lists, blockquotes, links) into valid
 * Telegram HTML with strict `&`, `<`, `>` entity escaping.
 */
export function markdownToTelegramHtml(
  markdown: string,
  options?: { allowBlockquote?: boolean },
): string {
  const allowBlockquote = options?.allowBlockquote !== false;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence: { char: "`" | "~"; length: number; lang: string } | null = null;
  let fenceLines: string[] = [];
  let quoteLines: string[] = [];

  const flushQuote = (): void => {
    if (quoteLines.length === 0) return;
    out.push(`<blockquote>${quoteLines.map((l) => formatInlineMarkdown(l)).join("\n")}</blockquote>`);
    quoteLines = [];
  };

  const flushFence = (): void => {
    if (inFence === null) return;
    const escapedCode = escapeHtml(fenceLines.join("\n"));
    const langAttr =
      inFence.lang.length > 0 && /^[A-Za-z0-9_+#.-]+$/.test(inFence.lang)
        ? ` class="language-${escapeHtmlAttr(inFence.lang)}"`
        : "";
    out.push(`<pre><code${langAttr}>${escapedCode}</code></pre>`);
    inFence = null;
    fenceLines = [];
  };

  for (const line of lines) {
    const marker = fenceMarker(line);
    if (inFence !== null) {
      if (marker !== null && marker.char === inFence.char && marker.length >= inFence.length && marker.info === "") {
        flushFence();
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    if (marker !== null && (marker.char === "~" || !marker.info.includes("`"))) {
      flushQuote();
      const lang = marker.info.split(/\s+/)[0] ?? "";
      inFence = { char: marker.char, length: marker.length, lang };
      fenceLines = [];
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(line);
    if (quoteMatch !== null) {
      if (allowBlockquote) {
        quoteLines.push(quoteMatch[1]!);
      } else {
        out.push(`│ ${formatInlineMarkdown(quoteMatch[1]!)}`);
      }
      continue;
    }
    flushQuote();

    const headingMatch = /^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (headingMatch !== null) {
      out.push(`<b>${formatInlineMarkdown(headingMatch[1]!.trim(), { inBold: true })}</b>`);
      continue;
    }

    if (/^\s{0,3}(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("────────");
      continue;
    }

    const bulletMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bulletMatch !== null) {
      out.push(`${bulletMatch[1]}• ${formatInlineMarkdown(bulletMatch[2]!)}`);
      continue;
    }

    out.push(formatInlineMarkdown(line));
  }

  flushQuote();
  flushFence();
  return out.join("\n");
}

/**
 * Splits Markdown with fence-aware chunking and converts every chunk into valid
 * Telegram HTML guaranteed to stay within Telegram's 4096-char hard limit.
 */
function renderMarkdownChunks(text: string): string[] {
  const out: string[] = [];
  const visit = (raw: string, limit: number): void => {
    const html = markdownToTelegramHtml(raw);
    if (html.length <= TELEGRAM_HARD_LIMIT || raw.length <= 1) {
      out.push(html.length <= TELEGRAM_HARD_LIMIT ? html : truncateHtml(html, TELEGRAM_HARD_LIMIT));
      return;
    }
    const parts = splitMessage(raw, limit);
    if (parts.length === 1 && parts[0] === raw) {
      const mid = Math.max(1, Math.floor(raw.length / 2));
      visit(raw.slice(0, mid), Math.max(1, Math.floor(limit / 2)));
      visit(raw.slice(mid), Math.max(1, Math.floor(limit / 2)));
      return;
    }
    for (const part of parts) visit(part, Math.max(1, Math.floor(limit / 2)));
  };
  visit(text, DEFAULT_CHUNK_LIMIT);
  return out;
}

/** Strips HTML tags for the plain-text retry after a 400 parse error. */
function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

/** Strips HTML tags and decodes basic entities for plain-text fallback after a 400 parse error. */
function toPlainTextFallback(html: string): string {
  return stripTags(html)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** True when Telegram reports that editMessageText is a no-op (message already has that text). */
function isNotModifiedError(err: GrammyError): boolean {
  return err.description.toLowerCase().includes("message is not modified");
}

const HTML_TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9]*)(?:\s[^>]*)?>/y;
const HTML_ENTITY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/y;

/**
 * Truncates an HTML string to at most `maxLen` UTF-16 code units without
 * cutting mid-tag, mid-entity, or mid-surrogate pair, closing any open tags.
 */
export function truncateHtml(html: string, maxLen: number): string {
  if (html.length <= maxLen) return html;
  if (maxLen <= 0) return "";
  const ellipsis = "…";
  const closeSuffix = (stack: readonly string[]): string => {
    let s = "";
    for (let j = stack.length - 1; j >= 0; j--) s += `</${stack[j]}>`;
    return s;
  };
  let out = "";
  const openTags: string[] = [];
  let i = 0;
  let truncated = false;
  while (i < html.length) {
    const ch0 = html[i]!;
    if (ch0 === "<") {
      HTML_TAG_RE.lastIndex = i;
      const tagMatch = HTML_TAG_RE.exec(html);
      if (tagMatch !== null) {
        const token = tagMatch[0]!;
        const isClosing = tagMatch[1] === "/";
        const tagName = tagMatch[2]!.toLowerCase();
        if (isClosing) {
          const idx = openTags.lastIndexOf(tagName);
          if (idx !== -1) {
            const nextStack = openTags.slice(0, idx);
            if (out.length + token.length + ellipsis.length + closeSuffix(nextStack).length > maxLen) {
              truncated = true;
              break;
            }
            out += token;
            openTags.length = idx;
          } else if (out.length + token.length + ellipsis.length + closeSuffix(openTags).length <= maxLen) {
            out += token;
          } else {
            truncated = true;
            break;
          }
        } else if (token.endsWith("/>")) {
          if (out.length + token.length + ellipsis.length + closeSuffix(openTags).length > maxLen) {
            truncated = true;
            break;
          }
          out += token;
        } else {
          const nextStack = [...openTags, tagName];
          if (out.length + token.length + ellipsis.length + closeSuffix(nextStack).length > maxLen) {
            truncated = true;
            break;
          }
          out += token;
          openTags.push(tagName);
        }
        i += token.length;
        continue;
      }
    }
    if (ch0 === "&") {
      HTML_ENTITY_RE.lastIndex = i;
      const entityMatch = HTML_ENTITY_RE.exec(html);
      if (entityMatch !== null) {
        const token = entityMatch[0]!;
        if (out.length + token.length + ellipsis.length + closeSuffix(openTags).length > maxLen) {
          truncated = true;
          break;
        }
        out += token;
        i += token.length;
        continue;
      }
    }
    const cp = html.codePointAt(i)!;
    const unit = cp > 0xffff ? html.slice(i, i + 2) : ch0;
    if (out.length + unit.length + ellipsis.length + closeSuffix(openTags).length > maxLen) {
      truncated = true;
      break;
    }
    out += unit;
    i += unit.length;
  }
  if (!truncated) return out;
  return `${out}${ellipsis}${closeSuffix(openTags)}`;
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
// Verbosity filtering & compact Telegram formatting
// ---------------------------------------------------------------------------

/** Collapses whitespace and caps text to `maxChars` (cutting at a word boundary when possible). */
function compactSummary(text: string, maxChars: number = COMPACT_SUMMARY_CHARS): { text: string; truncated: boolean } {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  const slice = normalized.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.75) ? slice.slice(0, lastSpace) : slice;
  return { text: `${cut.trimEnd()}…`, truncated: true };
}

/** Formats elapsed seconds compactly for live progress status cards (e.g. `45s`, `3m 12s`, `1h 5m`). */
export function formatProgressElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Renders a compact unicode progress bar of `width` cells for wave status cards. */
export function formatProgressBar(done: number, total: number, width = 8): string {
  const safeWidth = Math.max(1, Math.floor(width));
  if (total <= 0) return "░".repeat(safeWidth);
  const clamped = Math.max(0, Math.min(total, done));
  const filled = Math.round((clamped / total) * safeWidth);
  return `${"▓".repeat(filled)}${"░".repeat(safeWidth - filled)}`;
}

/** Compact per-task status icon for Telegram live progress cards. */
export function taskStatusIcon(status: TaskStatus): string {
  switch (status) {
    case "done":
      return "✅";
    case "in_progress":
      return "⏳";
    case "waiting_approval":
      return "⏸";
    case "blocked":
      return "🚧";
    case "failed":
      return "❌";
    case "cancelled":
      return "🚫";
    case "ready":
    case "todo":
    default:
      return "⏸";
  }
}

function formatTaskStatusLabel(status: TaskStatus, t: TelegramStrings): string {
  switch (status) {
    case "done":
      return t.statusDone;
    case "failed":
      return t.statusFailed;
    case "blocked":
      return t.statusBlocked;
    case "waiting_approval":
      return t.statusWaitingApproval;
    case "cancelled":
      return t.statusCancelled;
    case "in_progress":
    case "ready":
    case "todo":
    default:
      return t.statusRunning;
  }
}

function resolveTerminalTaskStatus(
  status: TaskStatus,
  outcomeKind?: string,
): "done" | "failed" | "cancelled" | null {
  if (status === "done" || status === "failed" || status === "cancelled") {
    return status;
  }
  if (outcomeKind === "done" || outcomeKind === "failed" || outcomeKind === "cancelled") {
    return outcomeKind;
  }
  return null;
}

const APPROVAL_COMMAND_KEYS = new Set(["command", "CommandLine", "cmd", "script"]);

/**
 * Strips redundant repetitions of `safeTitle` from an approval preview built
 * by `formatPermissionPreview()` (its bare header line and any command JSON
 * field whose value merely repeats `safeTitle`). Returns `""` when the preview
 * adds no distinct information beyond the title.
 */
export function dedupeApprovalPreview(safeTitle: string, safePreview: string): string {
  const trimmedTitle = safeTitle.trim();
  const trimmedPreview = safePreview.trim();
  if (trimmedPreview.length === 0 || trimmedPreview === trimmedTitle) {
    return "";
  }

  let rest = safePreview;
  if (safeTitle.length > 0 && rest.startsWith(`${safeTitle}\n`)) {
    rest = rest.slice(safeTitle.length + 1).trimStart();
  } else if (trimmedTitle.length > 0 && rest.startsWith(`${trimmedTitle}\n`)) {
    rest = rest.slice(trimmedTitle.length + 1).trimStart();
  } else {
    return safePreview;
  }

  const trimmedRest = rest.trim();
  if (trimmedRest.length === 0) return "";

  const normalizedTitle = trimmedTitle.replace(/^Running:\s+/i, "");
  const matchesTitle = (value: string): boolean => {
    const trimmed = value.trim();
    return trimmed === trimmedTitle || trimmed === normalizedTitle;
  };

  // Separate an optional trailing `paths: ...` line added by formatPermissionPreview.
  let body = trimmedRest;
  let pathsLine = "";
  const pathsIdx = body.lastIndexOf("\npaths: ");
  if (pathsIdx >= 0) {
    pathsLine = body.slice(pathsIdx + 1).trim();
    body = body.slice(0, pathsIdx).trim();
  } else if (body.startsWith("paths: ")) {
    return body;
  }

  if (body === "(no input)") {
    return pathsLine;
  }

  // Parse a JSON rawInput object and drop command keys that merely repeat the title.
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const remaining: Record<string, unknown> = {};
        let dropped = false;
        for (const [key, value] of Object.entries(record)) {
          if (APPROVAL_COMMAND_KEYS.has(key) && typeof value === "string" && matchesTitle(value)) {
            dropped = true;
            continue;
          }
          remaining[key] = value;
        }
        if (dropped) {
          const parts: string[] = [];
          if (Object.keys(remaining).length > 0) {
            parts.push(JSON.stringify(remaining, null, 2));
          }
          if (pathsLine.length > 0) {
            parts.push(pathsLine);
          }
          return parts.join("\n");
        }
      }
    } catch {
      // Handle a single-key command JSON truncated by formatPermissionPreview.
      const truncatedMatch = /^\{\s*"(?:command|CommandLine|cmd|script)"\s*:\s*"((?:\\.|[^"\\])*?)… \[truncated\]$/.exec(
        body,
      );
      if (truncatedMatch !== null) {
        const escapedFragment = truncatedMatch[1]!;
        const titleJsonInner = JSON.stringify(trimmedTitle).slice(1, -1);
        const normJsonInner = JSON.stringify(normalizedTitle).slice(1, -1);
        if (
          escapedFragment.length >= 10 &&
          (titleJsonInner.startsWith(escapedFragment) || normJsonInner.startsWith(escapedFragment))
        ) {
          return pathsLine;
        }
      }
    }
  }

  return trimmedRest;
}

/** Formats an already-redacted approval preview according to `verbosity`. */
function formatApprovalPreview(
  safePreview: string,
  verbosity: TelegramVerbosity,
  t: TelegramStrings,
): string {
  if (verbosity === "verbose") {
    const escapedPreview = escapeHtml(truncate(safePreview, APPROVAL_PREVIEW_CHARS));
    // Keep the whole prompt under one chunk without cutting an entity/tag.
    return truncateHtml(escapedPreview, APPROVAL_PREVIEW_CHARS);
  }
  if (safePreview.length <= COMPACT_APPROVAL_PREVIEW_CHARS) {
    return escapeHtml(safePreview);
  }
  const slice = safePreview.slice(0, COMPACT_APPROVAL_PREVIEW_CHARS);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const cut = lastBreak >= Math.floor(COMPACT_APPROVAL_PREVIEW_CHARS * 0.75) ? slice.slice(0, lastBreak) : slice;
  return escapeHtml(`${cut.trimEnd()}… ${t.truncated}`);
}

export interface DiffFileStat {
  path: string;
  added: number;
  removed: number;
}

export interface DiffStatSummary {
  files: DiffFileStat[];
  totalAdded: number;
  totalRemoved: number;
}

/** Parses changed file paths and +/- line counts from a unified git diff. */
export function parseDiffStat(diff: string | null | undefined): DiffStatSummary {
  if (!diff || diff.trim().length === 0) {
    return { files: [], totalAdded: 0, totalRemoved: 0 };
  }
  const files: DiffFileStat[] = [];
  let current: DiffFileStat | null = null;
  let inHunk = false;
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const line of diff.replace(/\r\n/g, "\n").split("\n")) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHeader !== null) {
      current = { path: gitHeader[2]!.trim(), added: 0, removed: 0 };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (current === null) {
      const plusHeader = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
      if (plusHeader !== null && plusHeader[1] !== "/dev/null") {
        current = { path: plusHeader[1]!.trim(), added: 0, removed: 0 };
        files.push(current);
        inHunk = false;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      current.added += 1;
      totalAdded += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      current.removed += 1;
      totalRemoved += 1;
    }
  }
  return { files, totalAdded, totalRemoved };
}

const STRUCTURED_REPORT_HEADING_RE =
  /^(?:#{1,4}\s+|(?:\*\*|__)\s*)(?:summary|done|result|results|changes|completed|what\s+(?:i\s+)?(?:did|changed)|overview|final\s+report|итог(?:и)?|резюме|сделано|результат(?:ы)?|изменения)\b/i;

const BARE_SUMMARY_LABEL_RE =
  /^(?:#{1,4}\s+|(?:\*\*|__)\s*)(?:summary|overview|final\s+report|итог(?:и)?|резюме)\s*[:*#_\s-]*$/i;

const INTERMEDIATE_CHATTER_RE =
  /^(?:let me|i(?:'ll| will| am going to|’ll)\s+(?:start|check|read|inspect|run|look|investigate|wait|verify|now|first)|now\s+(?:let me|i'll|i will|running|checking|waiting)|checking\s+(?:on\s+)?|reading\s+|inspecting\s+|looking\s+at\s+|starting\s+|running\s+(?:the\s+)?(?:tests|build|typecheck|gates|checks|command)|waiting\s+(?:for|on)\s+|still\s+running\b|command\s+is\s+still\s+running\b|background\s+(?:command|task|process)\b|polling\b|first,?\s+let me|сначала\s+|проверю\s+|запущу\s+|посмотрю\s+|жду\s+|выполняется в фоне\b)/i;

const BACKGROUND_WAIT_RE =
  /\b(?:waiting\s+for\s+(?:the\s+)?(?:background|command|tests|build|task)|still\s+running\s+in\s+(?:the\s+)?background|running\s+in\s+(?:the\s+)?background|background\s+(?:command|task|process)\s+(?:is\s+)?(?:still\s+)?running|will\s+wait\s+for\s+(?:it|the\s+command)\s+to\s+finish|жд(?:у|ём)\s+завершени|выполняется в фоне)\b/i;

function isChatterLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  return INTERMEDIATE_CHATTER_RE.test(trimmed) || BACKGROUND_WAIT_RE.test(trimmed);
}

/**
 * Strips leading intermediate worker chatter (e.g. background-wait lines) when
 * a structured final report follows, and splits the cleaned text into a 2–3
 * line executive summary plus extended details for `<blockquote expandable>`.
 */
export function extractExecutiveSummary(
  rawText: string,
  maxSummaryChars: number = COMPACT_SUMMARY_CHARS,
): { summary: string; details: string; cleanedFull: string } {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length === 0) {
    return { summary: "", details: "", cleanedFull: "" };
  }

  let lines = normalized.split("\n");

  // 1. If a structured report heading follows leading chatter, start at that heading.
  let headingIdx = -1;
  let inFence: OpenFence | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = fenceMarker(line);
    if (inFence !== null) {
      if (marker !== null && marker.char === inFence.char && marker.length >= inFence.length && marker.info === "") {
        inFence = null;
      }
      continue;
    }
    if (marker !== null && (marker.char === "~" || !marker.info.includes("`"))) {
      inFence = { char: marker.char, length: marker.length };
      continue;
    }
    if (i > 0 && STRUCTURED_REPORT_HEADING_RE.test(line.trim())) {
      headingIdx = i;
      break;
    }
  }
  if (headingIdx > 0 && lines.slice(0, headingIdx).some((l) => isChatterLine(l))) {
    lines = lines.slice(headingIdx);
  } else {
    // 2. Otherwise drop leading chatter lines as long as substantive text remains.
    let start = 0;
    while (start < lines.length) {
      const trimmed = lines[start]!.trim();
      if (trimmed.length === 0 || isChatterLine(trimmed)) {
        start++;
      } else {
        break;
      }
    }
    if (start > 0 && start < lines.length) {
      lines = lines.slice(start);
    }
  }

  const cleanedFull = lines.join("\n").trim();
  if (cleanedFull.length === 0) {
    return { summary: "", details: "", cleanedFull: "" };
  }

  const nonEmptyLines = lines.filter((l) => l.trim().length > 0);
  const hasFence = lines.some((l) => fenceMarker(l) !== null);
  if (!hasFence && nonEmptyLines.length <= EXECUTIVE_SUMMARY_MAX_LINES && cleanedFull.length <= maxSummaryChars) {
    return { summary: cleanedFull, details: "", cleanedFull };
  }

  // Skip a bare leading label like `## Summary` for the executive snippet.
  let summaryStart = 0;
  while (summaryStart < lines.length && lines[summaryStart]!.trim().length === 0) summaryStart++;
  if (summaryStart < lines.length - 1 && BARE_SUMMARY_LABEL_RE.test(lines[summaryStart]!.trim())) {
    summaryStart++;
    while (summaryStart < lines.length && lines[summaryStart]!.trim().length === 0) summaryStart++;
  }

  const picked: string[] = [];
  let charCount = 0;
  let truncatedMidLine = false;
  let cursor = summaryStart;

  while (cursor < lines.length && picked.length < EXECUTIVE_SUMMARY_MAX_LINES) {
    const rawLine = lines[cursor]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      cursor++;
      continue;
    }
    if (fenceMarker(rawLine) !== null) {
      break;
    }
    if (picked.length > 0 && /^\s{0,3}#{1,6}\s+/.test(rawLine)) {
      break;
    }
    const sepLen = picked.length > 0 ? 1 : 0;
    const remainingBudget = maxSummaryChars - charCount - sepLen;
    if (remainingBudget <= 20) {
      truncatedMidLine = true;
      break;
    }
    if (trimmed.length <= remainingBudget) {
      picked.push(trimmed);
      charCount += sepLen + trimmed.length;
      cursor++;
    } else {
      const slice = trimmed.slice(0, remainingBudget);
      const lastSpace = slice.lastIndexOf(" ");
      const cut = lastSpace >= Math.floor(remainingBudget * 0.7) ? slice.slice(0, lastSpace) : slice;
      picked.push(`${cut.trimEnd()}…`);
      truncatedMidLine = true;
      cursor++;
      break;
    }
  }

  const summary = picked.join("\n").trim();
  const remainder = lines.slice(cursor).join("\n").trim();
  // When the summary cut mid-paragraph or skipped a heading, show full cleaned text on expand.
  const details = truncatedMidLine || summaryStart > 0 || remainder.length === 0 ? cleanedFull : remainder;
  return {
    summary: summary.length > 0 ? summary : compactSummary(cleanedFull, maxSummaryChars).text,
    details: details === summary ? "" : details,
    cleanedFull,
  };
}

export type TaskCardKind = "done" | "failed" | "blocked";

export interface FormattedTelegramCard {
  /** Ready-to-send Telegram HTML (when isHtml === true) or Markdown text (when isHtml === false). */
  text: string;
  isHtml: boolean;
  replyMarkup?: InlineKeyboard;
}

/** Builds mobile-friendly inline action buttons for a task card. */
export function buildTaskCardKeyboard(
  taskId: string,
  opts: { showRetry: boolean; t: TelegramStrings },
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(opts.t.btnFullReport, `task_report:${taskId}`)
    .text(opts.t.btnDiffFiles, `task_diff:${taskId}`)
    .row()
    .text(opts.t.btnTimeline, `task_timeline:${taskId}`);
  if (opts.showRetry) {
    kb.text(opts.t.btnRetry, `task_retry:${taskId}`);
  }
  return kb;
}

/** Formats a single commit line (`abc1234 msg`) as Telegram HTML with code SHA. */
function formatCommitHtml(commit: string): string {
  const m = /^([0-9a-f]{7,40})\s+([\s\S]+)$/i.exec(commit.trim());
  if (m !== null) {
    return `• <code>${escapeHtml(m[1]!)}</code> ${escapeHtml(m[2]!)}`;
  }
  return `• ${escapeHtml(commit.trim())}`;
}

/** Extracts `Commits:\n• ...` lines from a done notice body. */
function parseCommitsFromNotice(rawBody: string): { body: string; commits: string[] } {
  const commitsIdx = rawBody.search(/(?:^|\n\n)Commits:\n/);
  if (commitsIdx < 0) return { body: rawBody, commits: [] };
  const body = rawBody.slice(0, commitsIdx).trim();
  const commitsSection = rawBody.slice(commitsIdx).replace(/^(?:\n\n)?Commits:\n/, "");
  const commits = commitsSection
    .split("\n")
    .map((line) => line.replace(/^\s*[•\-*]\s*/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("… (+"));
  return { body, commits };
}

/** Renders a rich Telegram HTML task card with clean summary, metadata, and `<blockquote expandable>`. */
function buildRichTaskCard(opts: {
  emoji: string;
  status: string;
  taskId: string;
  projectSlug?: string | null;
  title?: string | null;
  branchName?: string | null;
  prUrl?: string | null;
  body: string;
  commits?: readonly string[];
  diffStat?: DiffStatSummary | null;
  durationLabel?: string | null;
  t: TelegramStrings;
}): string {
  const slug = opts.projectSlug?.trim() || null;
  const title = opts.title?.trim() || null;
  let headlineCore: string;
  if (slug && title) {
    headlineCore = `${opts.status} (${slug}): ${title}`;
  } else if (title) {
    headlineCore = `${opts.status}: ${title}`;
  } else if (slug) {
    headlineCore = `${opts.status} (${slug})`;
  } else {
    headlineCore = `${opts.status} (${opts.taskId})`;
  }
  let headline = `${opts.emoji} <b>${escapeHtml(headlineCore)}</b>`;
  if (opts.prUrl && isValidHttpUrl(opts.prUrl)) {
    headline += ` · <a href="${escapeHtmlAttr(opts.prUrl)}">PR</a>`;
  } else if (opts.prUrl) {
    headline += ` · ${escapeHtml(opts.prUrl)}`;
  }

  const metaParts: string[] = [];
  if (opts.diffStat && opts.diffStat.files.length > 0) {
    metaParts.push(
      `📁 ${opts.diffStat.files.length} ${escapeHtml(opts.t.filesLabel)} (+${opts.diffStat.totalAdded}/-${opts.diffStat.totalRemoved})`,
    );
  }
  const commits = opts.commits ?? [];
  if (commits.length > 0) {
    metaParts.push(`📝 ${commits.length} ${escapeHtml(opts.t.commitsLabel)}`);
  }
  if (opts.durationLabel) {
    metaParts.push(`⏱ ${escapeHtml(opts.durationLabel)}`);
  }
  if (opts.branchName && opts.branchName.trim().length > 0) {
    metaParts.push(`<code>${escapeHtml(opts.branchName.trim())}</code>`);
  }

  const extracted = extractExecutiveSummary(opts.body, COMPACT_SUMMARY_CHARS);
  const summaryHtml = extracted.summary.length > 0 ? markdownToTelegramHtml(extracted.summary) : "";

  const headerParts = [headline];
  if (metaParts.length > 0) {
    headerParts.push(metaParts.join(" · "));
  }
  if (summaryHtml.length > 0) {
    headerParts.push(summaryHtml);
  }
  const baseHtml = headerParts.join("\n");

  const detailBlocks: string[] = [];
  if (extracted.details.length > 0) {
    detailBlocks.push(markdownToTelegramHtml(extracted.details, { allowBlockquote: false }));
  }
  if (commits.length > 0) {
    const shown = commits.slice(0, 6).map(formatCommitHtml);
    if (commits.length > 6) {
      shown.push(`• … (+${commits.length - 6})`);
    }
    detailBlocks.push(`<b>${escapeHtml(opts.t.commitsLabel)}:</b>\n${shown.join("\n")}`);
  }
  if (detailBlocks.length === 0) {
    return truncateHtml(baseHtml, TELEGRAM_HARD_LIMIT);
  }

  const wrapperOverhead = "\n\n<blockquote expandable></blockquote>".length;
  const maxDetailsLen = TELEGRAM_HARD_LIMIT - baseHtml.length - wrapperOverhead - 16;
  if (maxDetailsLen < 40) {
    return truncateHtml(baseHtml, TELEGRAM_HARD_LIMIT);
  }
  const clampedDetails = truncateHtml(detailBlocks.join("\n\n"), maxDetailsLen);
  return `${baseHtml}\n\n<blockquote expandable>${clampedDetails}</blockquote>`;
}

/** Strips a leading `⏸ Task <id> (...) blocked — <title>: ` or `⏸ Task <id> blocked (<slug>): ` prefix. */
function parseBlockedHeader(
  text: string,
  lookupTask?: (taskId: string) => TaskRecord | null,
): { taskId: string; projectSlug: string | null; title: string | null; body: string } | null {
  const trimmed = text.trimStart();
  // Format 1 (worker judge block): `⏸ Task t_xxx (slug) blocked — title: body`
  const withDash = /^(?:⏸\s+|❓\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+\(([^)]+)\)\s+blocked\s+[—-]\s+([\s\S]+)$/.exec(trimmed);
  if (withDash !== null) {
    const taskId = withDash[1]!;
    const projectSlug = withDash[2]!.trim() || null;
    const rest = withDash[3]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    if (dbTask && rest.startsWith(`${dbTask.title}:`)) {
      return {
        taskId,
        projectSlug: projectSlug ?? dbTask.projectSlug,
        title: dbTask.title,
        body: rest.slice(dbTask.title.length + 1).trimStart(),
      };
    }
    const colonIdx = rest.indexOf(": ");
    if (colonIdx > 0 && !rest.slice(0, colonIdx).includes("\n")) {
      return {
        taskId,
        projectSlug: projectSlug ?? dbTask?.projectSlug ?? null,
        title: rest.slice(0, colonIdx).trim(),
        body: rest.slice(colonIdx + 2).trimStart(),
      };
    }
    return {
      taskId,
      projectSlug: projectSlug ?? dbTask?.projectSlug ?? null,
      title: dbTask?.title ?? null,
      body: rest,
    };
  }

  // Format 2 (daemon system notice): `⏸ Task t_xxx blocked (slug): body`
  const withSlug = /^(?:⏸\s+|❓\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+blocked(?:\s+\(([^)]+)\))?:\s*([\s\S]*)$/.exec(trimmed);
  if (withSlug !== null) {
    const taskId = withSlug[1]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    return {
      taskId,
      projectSlug: withSlug[2]?.trim() || dbTask?.projectSlug || null,
      title: dbTask?.title ?? null,
      body: withSlug[3] ?? "",
    };
  }

  // Format 3 (legacy sendTaskQuestion): `❓ Task t_xxx is blocked\n\nbody`
  const legacy = /^(?:⏸\s+|❓\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+is blocked(?:\s*\n+([\s\S]*))?$/.exec(trimmed);
  if (legacy !== null) {
    const taskId = legacy[1]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    return {
      taskId,
      projectSlug: dbTask?.projectSlug ?? null,
      title: dbTask?.title ?? null,
      body: legacy[2] ?? "",
    };
  }

  return null;
}

/** Detects whether a notice text is a terminal task notice (for attaching buttons in verbose mode). */
function detectTerminalTaskNotice(trimmed: string): { taskId: string; kind: TaskCardKind } | null {
  const doneMatch = /^(?:✅\s+|✓\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+done\b/.exec(trimmed);
  if (doneMatch !== null) return { taskId: doneMatch[1]!, kind: "done" };
  const failedMatch = /^(?:❌\s+|✕\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+(?:failed\b|timed out\b)/.exec(trimmed);
  if (failedMatch !== null) return { taskId: failedMatch[1]!, kind: "failed" };
  const blocked = parseBlockedHeader(trimmed);
  if (blocked !== null) return { taskId: blocked.taskId, kind: "blocked" };
  return null;
}

/**
 * Filters and formats a redacted outbound system/task notice into a rich
 * Telegram card (with HTML, `<blockquote expandable>`, and inline buttons).
 * Returns `null` when suppressed by verbosity.
 */
export function formatTelegramNoticeCard(
  safeText: string,
  verbosity: TelegramVerbosity,
  lookupTask?: (taskId: string) => TaskRecord | null,
  language: TelegramLanguage = "en",
): FormattedTelegramCard | null {
  const t = getTelegramStrings(language);
  const trimmed = safeText.trimStart();

  if (verbosity === "verbose") {
    const terminal = detectTerminalTaskNotice(trimmed);
    return {
      text: safeText,
      isHtml: false,
      ...(terminal !== null
        ? {
            replyMarkup: buildTaskCardKeyboard(terminal.taskId, {
              showRetry: terminal.kind === "failed" || terminal.kind === "blocked",
              t,
            }),
          }
        : {}),
    };
  }

  // Background notices suppressed in both "normal" and "quiet".
  if (/^▶\s+Task\s+t_[A-Za-z0-9_]+\s+started\b/.test(trimmed)) return null;
  if (/^Recovered\s+\d+\s+(?:interrupted\s+)?task\(s\)/.test(trimmed)) return null;
  if (/^🧹\s*Curator\b/.test(trimmed)) return null;
  if (/^🎓\s*(?:Skills updated|Skill proposal)\b/.test(trimmed)) return null;
  if (/^Project fact (?:learned|proposed|not saved)\b/.test(trimmed)) return null;

  // Done notices: rich card in "normal", suppressed in "quiet".
  const doneMatch = /^(?:✅\s+|✓\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+done(?:\s+\(([^)]+)\))?(?::\s*([^\n]*))?([\s\S]*)$/.exec(
    trimmed,
  );
  if (doneMatch !== null) {
    if (verbosity === "quiet") return null;
    const taskId = doneMatch[1]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    const projectSlug = doneMatch[2]?.trim() || dbTask?.projectSlug || null;
    const headerRest = (doneMatch[3] ?? "").trim();
    const prMatch = /\s*·\s*PR:\s*(\S+)/.exec(headerRest);
    const prUrl = prMatch?.[1] ?? dbTask?.prUrl ?? null;
    const branchMatch = /\s*·\s*branch:\s*([^\s·(]+)/.exec(headerRest);
    const branchName = branchMatch?.[1] ?? dbTask?.branchName ?? null;
    const cleanedTitle = headerRest
      .replace(/\s*·\s*branch:\s*[^\n·]+/g, "")
      .replace(/\s*·\s*PR:\s*\S+/g, "")
      .trim();
    const rawBody = (doneMatch[4] ?? "").trim();
    const parsedCommits = parseCommitsFromNotice(rawBody);
    const commits =
      dbTask && dbTask.finalCommits.length > 0 ? dbTask.finalCommits : parsedCommits.commits;
    const diffStat = dbTask?.finalDiff ? parseDiffStat(dbTask.finalDiff) : null;
    const html = buildRichTaskCard({
      emoji: "✅",
      status: t.statusDone,
      taskId,
      projectSlug,
      title: cleanedTitle || dbTask?.title || null,
      branchName,
      prUrl,
      body: parsedCommits.body.length > 0 ? parsedCommits.body : rawBody,
      commits,
      diffStat,
      t,
    });
    return {
      text: html,
      isHtml: true,
      replyMarkup: buildTaskCardKeyboard(taskId, { showRetry: false, t }),
    };
  }

  // Failed / timed-out notices: rich card in both "normal" and "quiet".
  const failedMatch = /^(?:❌\s+|✕\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+failed(?:\s+\(([^)]+)\))?:\s*([\s\S]*)$/.exec(
    trimmed,
  );
  if (failedMatch !== null) {
    const taskId = failedMatch[1]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    const diffStat = dbTask?.finalDiff ? parseDiffStat(dbTask.finalDiff) : null;
    const html = buildRichTaskCard({
      emoji: "❌",
      status: t.statusFailed,
      taskId,
      projectSlug: failedMatch[2]?.trim() || dbTask?.projectSlug || null,
      title: dbTask?.title ?? null,
      branchName: dbTask?.branchName ?? null,
      body: failedMatch[3] ?? "",
      commits: dbTask?.finalCommits ?? [],
      diffStat,
      t,
    });
    return {
      text: html,
      isHtml: true,
      replyMarkup: buildTaskCardKeyboard(taskId, { showRetry: true, t }),
    };
  }
  const timedOutMatch = /^(?:❌\s+|✕\s+)?Task\s+(t_[A-Za-z0-9_]+)\s+(timed out[\s\S]*)$/.exec(trimmed);
  if (timedOutMatch !== null) {
    const taskId = timedOutMatch[1]!;
    const dbTask = lookupTask?.(taskId) ?? null;
    const html = buildRichTaskCard({
      emoji: "❌",
      status: t.statusFailed,
      taskId,
      projectSlug: dbTask?.projectSlug ?? null,
      title: dbTask?.title ?? null,
      branchName: dbTask?.branchName ?? null,
      body: timedOutMatch[2] ?? "",
      t,
    });
    return {
      text: html,
      isHtml: true,
      replyMarkup: buildTaskCardKeyboard(taskId, { showRetry: true, t }),
    };
  }

  // Blocked notices arriving via system messages: rich card in both "normal" and "quiet".
  const blocked = parseBlockedHeader(trimmed, lookupTask);
  if (blocked !== null) {
    const dbTask = lookupTask?.(blocked.taskId) ?? null;
    const diffStat = dbTask?.finalDiff ? parseDiffStat(dbTask.finalDiff) : null;
    const html = buildRichTaskCard({
      emoji: "❓",
      status: t.statusBlocked,
      taskId: blocked.taskId,
      projectSlug: blocked.projectSlug,
      title: blocked.title,
      branchName: dbTask?.branchName ?? null,
      body: blocked.body,
      commits: dbTask?.finalCommits ?? [],
      diffStat,
      t,
    });
    return {
      text: html,
      isHtml: true,
      replyMarkup: buildTaskCardKeyboard(blocked.taskId, { showRetry: true, t }),
    };
  }

  // Wave finished notices: compact in both "normal" and "quiet".
  const waveMatch = /^🏁\s*Wave\s+([\s\S]+)$/.exec(trimmed);
  if (waveMatch !== null) {
    const waveBody = waveMatch[1]!;
    const structuredWave = /^(\S+)\s+finished:\s+(\d+)\s+done,\s+(\d+)\s+failed,\s+(\d+)\s+cancelled$/.exec(
      waveBody.replace(/\s+/g, " ").trim(),
    );
    if (structuredWave !== null) {
      const [, waveId, done, failed, cancelled] = structuredWave;
      const text = `🏁 ${formatTemplate(t.waveFinished, {
        waveId: waveId!,
        done: done!,
        failed: failed!,
        cancelled: cancelled!,
      })}`;
      return {
        text: escapeHtml(text),
        isHtml: true,
        replyMarkup: new InlineKeyboard().text(t.btnFullReport, `wave_report:${waveId!}`),
      };
    }
    const summary = compactSummary(waveBody, COMPACT_SUMMARY_CHARS);
    return { text: escapeHtml(`🏁 ${t.wave} ${summary.text}`), isHtml: true };
  }

  // Quiet mode also suppresses non-actionable transient retry/resume notices.
  if (verbosity === "quiet") {
    if (trimmed === "Quota exhausted; retry scheduled" || trimmed.startsWith("▶ Dispatch resumed:")) {
      return null;
    }
  }

  return { text: safeText, isHtml: false };
}

/**
 * Filters and formats a redacted outbound system/task notice for Telegram
 * according to `verbosity`. Returns `null` when the notice should be suppressed
 * (never affects `hub.db`, Web UI, or CLI).
 */
export function formatTelegramNotice(
  safeText: string,
  verbosity: TelegramVerbosity,
  lookupTask?: (taskId: string) => TaskRecord | null,
  language: TelegramLanguage = "en",
): string | null {
  return formatTelegramNoticeCard(safeText, verbosity, lookupTask, language)?.text ?? null;
}

/** Formats a redacted blocked-task question card with inline buttons. */
export function formatTelegramTaskQuestionCard(
  taskId: string,
  safeQuestion: string,
  verbosity: TelegramVerbosity,
  lookupTask?: (taskId: string) => TaskRecord | null,
  language: TelegramLanguage = "en",
): FormattedTelegramCard {
  const t = getTelegramStrings(language);
  const replyMarkup = buildTaskCardKeyboard(taskId, { showRetry: true, t });
  if (verbosity === "verbose") {
    return {
      text: `${formatTemplate(t.taskBlockedVerbose, { taskId })}\n\n${safeQuestion}`,
      isHtml: false,
      replyMarkup,
    };
  }
  const parsed = parseBlockedHeader(safeQuestion, lookupTask);
  const dbTask = lookupTask?.(taskId) ?? null;
  const diffStat = dbTask?.finalDiff ? parseDiffStat(dbTask.finalDiff) : null;
  const html = buildRichTaskCard({
    emoji: "❓",
    status: t.statusBlocked,
    taskId,
    projectSlug: parsed?.projectSlug ?? dbTask?.projectSlug ?? null,
    title: parsed?.title ?? dbTask?.title ?? null,
    branchName: dbTask?.branchName ?? null,
    body: parsed !== null ? parsed.body : safeQuestion,
    commits: dbTask?.finalCommits ?? [],
    diffStat,
    t,
  });
  return { text: html, isHtml: true, replyMarkup };
}

/** Formats a redacted blocked-task question for Telegram according to `verbosity`. */
export function formatTelegramTaskQuestion(
  taskId: string,
  safeQuestion: string,
  verbosity: TelegramVerbosity,
  lookupTask?: (taskId: string) => TaskRecord | null,
  language: TelegramLanguage = "en",
): string {
  return formatTelegramTaskQuestionCard(taskId, safeQuestion, verbosity, lookupTask, language).text;
}

function statusDisplayForTask(status: TaskRecord["status"], t: TelegramStrings): { emoji: string; label: string } {
  switch (status) {
    case "done":
      return { emoji: "✅", label: t.statusDone };
    case "failed":
      return { emoji: "❌", label: t.statusFailed };
    case "blocked":
      return { emoji: "❓", label: t.statusBlocked };
    case "in_progress":
      return { emoji: "▶️", label: "in_progress" };
    case "waiting_approval":
      return { emoji: "🔐", label: "waiting_approval" };
    case "ready":
      return { emoji: "⏳", label: "ready" };
    case "cancelled":
      return { emoji: "🚫", label: "cancelled" };
    default:
      return { emoji: "📝", label: status };
  }
}

function formatCompactDuration(sec: number | null): string | null {
  if (sec === null || !Number.isFinite(sec)) return null;
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

/** Renders a rich task inspection card + inline buttons directly from a DB `TaskRecord`. */
export function formatTaskInspectCard(
  task: TaskRecord,
  db: Database,
  secrets: string[],
  t: TelegramStrings,
  nowSec: number,
): FormattedTelegramCard {
  const { emoji, label } = statusDisplayForTask(task.status, t);
  const events = listTaskEvents(db, task.id);
  const metrics = computeTaskMetrics(task, events, nowSec);
  const rawBody = task.errorText?.trim() || task.resultSummary?.trim() || task.body.trim();
  const safeBody = redactSecrets(rawBody, secrets);
  const safeCommits = task.finalCommits.map((c) => redactSecrets(c, secrets));
  const diffStat = task.finalDiff ? parseDiffStat(redactSecrets(task.finalDiff, secrets)) : null;
  const html = buildRichTaskCard({
    emoji,
    status: label,
    taskId: task.id,
    projectSlug: task.projectSlug,
    title: redactSecrets(task.title, secrets),
    branchName: task.branchName ? redactSecrets(task.branchName, secrets) : null,
    prUrl: task.prUrl ? redactSecrets(task.prUrl, secrets) : null,
    body: safeBody,
    commits: safeCommits,
    diffStat,
    durationLabel: formatCompactDuration(metrics.durationSec),
    t,
  });
  const showRetry = task.status === "failed" || task.status === "blocked" || task.status === "cancelled";
  return {
    text: html,
    isHtml: true,
    replyMarkup: buildTaskCardKeyboard(task.id, { showRetry, t }),
  };
}

/** Renders a rich wave inspection card with `/task_<id>` deep-links and inline buttons. */
export function formatWaveInspectCard(
  wave: WaveSummary,
  secrets: string[],
  t: TelegramStrings,
): FormattedTelegramCard {
  const c = wave.counts;
  const header = `🏁 <b>${escapeHtml(t.wave)} <code>${escapeHtml(wave.waveId)}</code></b>`;
  const countsParts = [`✅ ${c.done}/${wave.total}`];
  if (c.in_progress > 0) countsParts.push(`▶️ ${c.in_progress}`);
  if (c.ready + c.todo > 0) countsParts.push(`⏳ ${c.ready + c.todo}`);
  if (c.waiting_approval > 0) countsParts.push(`🔐 ${c.waiting_approval}`);
  if (c.blocked > 0) countsParts.push(`❓ ${c.blocked}`);
  if (c.failed > 0) countsParts.push(`❌ ${c.failed}`);
  if (c.cancelled > 0) countsParts.push(`🚫 ${c.cancelled}`);

  const formatLine = (task: TaskRecord): string => {
    const { emoji } = statusDisplayForTask(task.status, t);
    const title = escapeHtml(redactSecrets(task.title, secrets));
    const slug = escapeHtml(task.projectSlug);
    return `${emoji} <b>${title}</b> (${slug}) · /task_${escapeHtml(task.id)}`;
  };

  const visibleLines = wave.tasks.slice(0, 8).map(formatLine);
  const overflowLines = wave.tasks.slice(8).map(formatLine);

  const flaggedNotes = wave.tasks
    .filter((task) => task.status === "blocked" || task.status === "failed")
    .map((task) => {
      const note = redactSecrets(task.errorText?.trim() || task.resultSummary?.trim() || "", secrets);
      const snippet = compactSummary(note, 180).text;
      return `• <code>${escapeHtml(task.id)}</code> (${escapeHtml(task.status)}): ${escapeHtml(snippet || "—")}`;
    });

  const parts = [header, countsParts.join(" · "), visibleLines.join("\n")];
  const baseHtml = parts.join("\n\n");
  const expandParts: string[] = [];
  if (overflowLines.length > 0) expandParts.push(overflowLines.join("\n"));
  if (flaggedNotes.length > 0) expandParts.push(flaggedNotes.join("\n"));

  let html = baseHtml;
  if (expandParts.length > 0) {
    const wrapperOverhead = "\n\n<blockquote expandable></blockquote>".length;
    const budget = TELEGRAM_HARD_LIMIT - baseHtml.length - wrapperOverhead - 16;
    if (budget >= 40) {
      html = `${baseHtml}\n\n<blockquote expandable>${truncateHtml(expandParts.join("\n\n"), budget)}</blockquote>`;
    }
  }
  html = truncateHtml(html, TELEGRAM_HARD_LIMIT);

  const kb = new InlineKeyboard().text(t.btnFullReport, `wave_report:${wave.waveId}`);
  const inspectTargets = [
    ...wave.tasks.filter((task) => task.status === "failed" || task.status === "blocked"),
    ...wave.tasks.filter((task) => task.status !== "failed" && task.status !== "blocked"),
  ].slice(0, 4);
  for (let i = 0; i < inspectTargets.length; i++) {
    const task = inspectTargets[i]!;
    if (i % 2 === 0) kb.row();
    const { emoji } = statusDisplayForTask(task.status, t);
    const shortTitle = task.title.length > 18 ? `${task.title.slice(0, 17)}…` : task.title;
    kb.text(`${emoji} ${shortTitle}`, `task_inspect:${task.id}`);
  }
  return { text: html, isHtml: true, replyMarkup: kb };
}

/** Formats a timeline event payload concisely for mobile readability. */
function summarizeTimelinePayload(payload: Record<string, unknown>, secrets: string[]): string {
  const pick = (key: string): string | null => {
    const val = payload[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
  };
  const pieces: string[] = [];
  const verdict = pick("verdict");
  if (verdict) pieces.push(`verdict=${verdict}`);
  const status = pick("status");
  if (status) pieces.push(`status=${status}`);
  const from = pick("from");
  if (from) pieces.push(`from=${from}`);
  const source = pick("source");
  if (source) pieces.push(`via ${source}`);
  const branch = pick("branchName");
  if (branch) pieces.push(branch);
  const prUrl = pick("prUrl");
  if (prUrl) pieces.push(prUrl);
  const text = pick("errorText") ?? pick("question") ?? pick("answer") ?? pick("reason") ?? pick("summary");
  if (text) pieces.push(text);
  if (pieces.length === 0) {
    const keys = Object.keys(payload);
    if (keys.length === 0) return "";
    pieces.push(JSON.stringify(payload));
  }
  return compactSummary(redactSecrets(pieces.join(" · "), secrets), 140).text;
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
  /** Throttle for live task/wave progress card edits on activity ticks; default 30_000 ms. */
  progressThrottleMs?: number;
  /** Interval for periodic Telegram `sendChatAction("typing")` heartbeat during active hub turns; default 4000 ms (0 disables). */
  typingIntervalMs?: number;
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
  /** Monotonic/epoch milliseconds for progress-card throttling; default Date.now. */
  nowMs?: () => number;
  /** Outbound attachment cap (spec §3.3); default 20 MB. */
  maxAttachmentBytes?: number;
  /** Inbound download cap (spec §3.4); default 20 MB. */
  maxInboundBytes?: number;
  /** Over-long finals/notices: chunked text or a single .md document (spec §3.3). */
  longMessages?: "chunk" | "document";
  /** Outbound notification filtering and compact formatting level; default "normal". */
  verbosity?: TelegramVerbosity;
  /** UI language for notices, approval cards, and button labels; default "en". */
  language?: TelegramLanguage;
  /** Where inbound files are saved (spec §3.4); default `<home>/inbox`. */
  inboxDir?: string;
  /** Optional local STT transcriber for inbound Telegram voice/audio notes (v0.9.1). */
  transcribeVoice?: (
    filePath: string,
  ) => Promise<{ ok: true; text: string; backend: string } | { ok: false; error: string; hint?: string }>;
  /** Optional live worktree diff reader for `[Diff / Files]` when `task.finalDiff` is absent. */
  getTaskDiff?: (task: TaskRecord) => Promise<TaskDiffSnapshot>;
  /** Optional update check callback for `/update` with inline install button. */
  checkUpdate?: () => Promise<UpdateCheckResult | null>;
  /** Optional safe in-daemon upgrade callback for `/update now` and `update_install` button. */
  runUpdate?: (opts?: { force?: boolean }) => Promise<HubUpdateOutcome>;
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

interface TaskLiveState {
  phase: string | null;
  lastTool: string | null;
  startedAt: number;
  lastActivityAt: number;
}

interface ProgressCardTracker {
  key: string;
  kind: "wave" | "task";
  waveId: string | null;
  taskId: string | null;
  /** Cached task metadata used as fallback when DB row is absent. */
  taskMeta: TaskRecord;
  startedAt: number;
  liveByTask: Map<string, TaskLiveState>;
  /** In-flight approval override bridges sync approval events and async DB transitions. */
  approvalOverrides: Map<string, "waiting_approval" | "in_progress">;
  messageId: number | null;
  chatId: number | null;
  lastSentHtml: string | null;
  lastFlushAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  finalized: boolean;
  finalStatus: TaskStatus | null;
  finalSummary: WaveSummary | null;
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
  private readonly nowMs: () => number;
  private readonly editThrottleMs: number;
  private readonly progressThrottleMs: number;
  private readonly typingIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retry429CapMs: number;
  private readonly retry429Max: number;
  private readonly maxAttachmentBytes: number;
  private readonly maxInboundBytes: number;
  private readonly longMessages: "chunk" | "document";
  private verbosity: TelegramVerbosity;
  private language: TelegramLanguage;
  private readonly inboxDir: string;
  private readonly promptMessages = new Map<string, PromptMessageRef>();
  private readonly progressCards = new Map<string, ProgressCardTracker>();

  private activeTurn: ActiveTurn | null = null;
  private typingTimer: ReturnType<typeof setInterval> | null = null;
  private typingInFlight = false;
  private readonly pendingHubApprovals = new Set<string>();
  private knownChatId: number | null = null;
  private warnedNoChatId = false;
  private running = false;
  private unsubscribe: (() => void) | null = null;
  private queueTail: Promise<unknown> = Promise.resolve();
  private updateInstallInFlight = false;

  constructor(deps: TelegramChannelDeps) {
    this.deps = deps;
    this.bot = deps.bot;
    this.db = deps.db;
    this.secrets = [...deps.secrets, deps.bot.token];
    this.log = deps.log ?? ((message) => console.error(`${new Date().toISOString()} ${message}`));
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.editThrottleMs = deps.editThrottleMs ?? DEFAULT_EDIT_THROTTLE_MS;
    this.progressThrottleMs = Math.max(0, deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS);
    this.typingIntervalMs =
      deps.typingIntervalMs === undefined
        ? DEFAULT_TYPING_INTERVAL_MS
        : Number.isFinite(deps.typingIntervalMs) && deps.typingIntervalMs > 0
          ? deps.typingIntervalMs
          : 0;
    this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retry429CapMs = deps.retry429CapMs ?? DEFAULT_RETRY_429_CAP_MS;
    this.retry429Max = deps.retry429Max ?? DEFAULT_RETRY_429_MAX;
    this.maxAttachmentBytes = deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxInboundBytes = deps.maxInboundBytes ?? DEFAULT_MAX_INBOUND_BYTES;
    this.longMessages = deps.longMessages ?? "chunk";
    this.verbosity = deps.verbosity ?? "normal";
    this.language = deps.language ?? "en";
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

  /** Updates the live outbound notification verbosity level (e.g. after `herald reload`). */
  updateVerbosity(verbosity: TelegramVerbosity): void {
    this.verbosity = verbosity;
  }

  /** Updates the live Telegram UI language (e.g. after `herald reload`). */
  updateLanguage(language: TelegramLanguage): void {
    this.language = language;
  }

  private get i18n(): TelegramStrings {
    return getTelegramStrings(this.language);
  }

  private safeGetTask(taskId: string): TaskRecord | null {
    try {
      return getTask(this.db, taskId);
    } catch {
      return null;
    }
  }

  private safeGetWaveSummary(waveId: string): WaveSummary | null {
    try {
      return getWaveSummary(this.db, waveId);
    } catch {
      return null;
    }
  }

  /** Redacts, filters, and formats an outbound notice card for Telegram; returns null when suppressed. */
  private formatOutboundNoticeCard(text: string): FormattedTelegramCard | null {
    const safe = redactSecrets(text, this.secrets);
    return formatTelegramNoticeCard(safe, this.verbosity, (id) => this.safeGetTask(id), this.language);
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
        this.stopTypingHeartbeat();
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
    this.clearProgressCards();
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
   * Sends a proactive notice to the owner chat. Returns false when suppressed
   * by verbosity, when no chat id is known, or when any chunk failed. Never throws.
   */
  async sendNotice(text: string, options?: { replyToMessageId?: number }): Promise<boolean> {
    const card = this.formatOutboundNoticeCard(text);
    if (card === null) return false;
    const sent = await this.enqueue(() => this.deliverFormattedCard(card, options));
    return sent === true;
  }

  /** Sends the inline-approval prompt with Approve/Deny buttons. Never throws. */
  async sendApprovalPrompt(approval: HubApprovalPending): Promise<boolean> {
    const sent = await this.enqueue(() => this.deliverApprovalPrompt(approval));
    return sent === true;
  }

  /** Sends a blocked task's question to the owner chat and records a
   * `blocked_question` task event mapping the sent message back to the task.
   */
  async sendTaskQuestion(taskId: string, question: string): Promise<boolean> {
    const sent = await this.enqueue(() => this.deliverTaskQuestion(taskId, question));
    return sent === true;
  }

  /** Waits for all queued outbound Telegram messages/edits to finish delivering. */
  async flushOutbound(): Promise<void> {
    await this.queueTail.catch(() => {});
  }

  // ----------------------------------------- live task/wave progress cards

  /**
   * Posts or immediately updates the single live progress card when a Kanban
   * task (standalone or inside a wave) starts. No-op in `"quiet"` verbosity.
   */
  onTaskStarted(task: TaskRecord): void {
    if (this.verbosity === "quiet") return;
    const nowSec = this.now();
    const tracker = this.getOrCreateProgressTracker(task, task.startedAt ?? nowSec);
    tracker.taskMeta = task;
    tracker.approvalOverrides.delete(task.id);
    tracker.liveByTask.set(task.id, {
      phase: null,
      lastTool: null,
      startedAt: task.startedAt ?? nowSec,
      lastActivityAt: nowSec,
    });
    this.scheduleProgressFlush(tracker, { immediate: true });
  }

  /**
   * Updates the active live progress card from a `task_activity` event.
   * Phase transitions edit immediately; steady-state tool/text ticks are
   * throttled to at most once every `progressThrottleMs` (default 30 s).
   */
  onTaskActivity(activity: TaskActivityEvent): void {
    if (this.verbosity === "quiet") return;
    const dbTask = this.safeGetTask(activity.taskId);
    const tracker =
      dbTask !== null
        ? this.progressCards.get(this.progressTrackerKey(dbTask)) ?? null
        : this.findProgressTrackerForTask(activity.taskId);

    if (tracker === null) {
      return;
    }
    if (dbTask !== null && tracker.kind === "task") {
      tracker.taskMeta = dbTask;
    }

    tracker.approvalOverrides.delete(activity.taskId);
    const prev = tracker.liveByTask.get(activity.taskId);
    const prevPhase = prev?.phase ?? null;
    const phaseChanged = prevPhase !== activity.phase;
    const nextTool =
      activity.kind === "tool_call"
        ? activity.summary
        : phaseChanged
          ? null
          : (prev?.lastTool ?? null);
    tracker.liveByTask.set(activity.taskId, {
      phase: activity.phase,
      lastTool: nextTool,
      startedAt: prev?.startedAt ?? dbTask?.startedAt ?? activity.timestamp,
      lastActivityAt: activity.timestamp,
    });

    if (activity.phase === "done" || activity.phase === "failed") {
      if (tracker.kind === "task") {
        this.finalizeProgressCard(tracker, { finalStatus: activity.phase });
        return;
      }
      if (tracker.waveId !== null) {
        const summary = this.safeGetWaveSummary(tracker.waveId);
        if (summary !== null && summary.finished) {
          this.finalizeProgressCard(tracker, { finalSummary: summary });
          return;
        }
      }
      this.scheduleProgressFlush(tracker, { immediate: true });
      return;
    }

    if (activity.phase === "blocked" || activity.phase === "quota_retry") {
      this.scheduleProgressFlush(tracker, { immediate: true });
      return;
    }

    this.scheduleProgressFlush(tracker, { immediate: phaseChanged });
  }

  /**
   * Handles a task finishing (`done` / `failed` / `cancelled` / `blocked` / `quota_retry`).
   * Standalone terminal tasks finalize and clear their tracker; wave tasks either
   * update the shared wave card immediately or finalize it when the wave completes.
   */
  onTaskFinished(task: TaskRecord, outcomeKind?: string): void {
    const key = this.progressTrackerKey(task);
    const tracker = this.progressCards.get(key);
    if (tracker === undefined || tracker.finalized) return;

    tracker.approvalOverrides.delete(task.id);
    const freshTask = this.safeGetTask(task.id) ?? task;
    if (tracker.kind === "task") {
      tracker.taskMeta = freshTask;
      const terminalStatus = resolveTerminalTaskStatus(freshTask.status, outcomeKind);
      if (terminalStatus !== null) {
        this.finalizeProgressCard(tracker, { finalStatus: terminalStatus });
        return;
      }
      // Non-terminal settle (e.g. blocked or quota_retry): reflect immediately and stop polling timer.
      if (freshTask.status === "blocked" || outcomeKind === "blocked") {
        const prev = tracker.liveByTask.get(task.id);
        tracker.liveByTask.set(task.id, {
          phase: "blocked",
          lastTool: prev?.lastTool ?? null,
          startedAt: prev?.startedAt ?? freshTask.startedAt ?? tracker.startedAt,
          lastActivityAt: this.now(),
        });
      }
      this.scheduleProgressFlush(tracker, { immediate: true });
      return;
    }

    if (tracker.waveId !== null) {
      const summary = this.safeGetWaveSummary(tracker.waveId);
      if (summary !== null && summary.finished) {
        this.finalizeProgressCard(tracker, { finalSummary: summary });
        return;
      }
    }
    this.scheduleProgressFlush(tracker, { immediate: true });
  }

  /** Performs the final edit on a wave's live progress card and clears its tracker. */
  onWaveFinished(summary: WaveSummary): void {
    const key = `wave:${summary.waveId}`;
    const tracker = this.progressCards.get(key);
    if (tracker === undefined || tracker.finalized) return;
    this.finalizeProgressCard(tracker, { finalSummary: summary });
  }

  private progressTrackerKey(task: Pick<TaskRecord, "id" | "waveId">): string {
    return task.waveId !== null && task.waveId.length > 0 ? `wave:${task.waveId}` : `task:${task.id}`;
  }

  private findProgressTrackerForTask(taskId: string): ProgressCardTracker | null {
    const direct = this.progressCards.get(`task:${taskId}`);
    if (direct !== undefined) return direct;
    const dbTask = this.safeGetTask(taskId);
    if (dbTask?.waveId) {
      const byWave = this.progressCards.get(`wave:${dbTask.waveId}`);
      if (byWave !== undefined) return byWave;
    }
    for (const tracker of this.progressCards.values()) {
      if (tracker.taskId === taskId || tracker.liveByTask.has(taskId)) {
        return tracker;
      }
    }
    return null;
  }

  private getOrCreateProgressTracker(task: TaskRecord, startedAtSec: number): ProgressCardTracker {
    const key = this.progressTrackerKey(task);
    const existing = this.progressCards.get(key);
    if (existing !== undefined && !existing.finalized) {
      return existing;
    }
    const isWave = task.waveId !== null && task.waveId.length > 0;
    const tracker: ProgressCardTracker = {
      key,
      kind: isWave ? "wave" : "task",
      waveId: isWave ? task.waveId : null,
      taskId: isWave ? null : task.id,
      taskMeta: task,
      startedAt: startedAtSec,
      liveByTask: new Map(),
      approvalOverrides: new Map(),
      messageId: null,
      chatId: null,
      lastSentHtml: null,
      lastFlushAtMs: -Infinity,
      timer: null,
      finalized: false,
      finalStatus: null,
      finalSummary: null,
    };
    this.progressCards.set(key, tracker);
    this.pruneOldProgressTrackers();
    return tracker;
  }

  private pruneOldProgressTrackers(): void {
    while (this.progressCards.size > MAX_TRACKED_PROGRESS_CARDS) {
      const oldestKey = this.progressCards.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.progressCards.get(oldestKey);
      if (oldest?.timer !== null && oldest?.timer !== undefined) {
        clearTimeout(oldest.timer);
        oldest.timer = null;
      }
      this.progressCards.delete(oldestKey);
    }
  }

  private clearProgressCards(): void {
    for (const tracker of this.progressCards.values()) {
      tracker.finalized = true;
      if (tracker.timer !== null) {
        clearTimeout(tracker.timer);
        tracker.timer = null;
      }
    }
    this.progressCards.clear();
  }

  private onTaskApprovalChange(taskId: string, override: "waiting_approval" | "in_progress"): void {
    if (this.verbosity === "quiet") return;
    const tracker = this.findProgressTrackerForTask(taskId);
    if (tracker === null || tracker.finalized) return;
    tracker.approvalOverrides.set(taskId, override);
    this.scheduleProgressFlush(tracker, { immediate: true });
  }

  private scheduleProgressFlush(
    tracker: ProgressCardTracker,
    opts: { immediate: boolean },
  ): void {
    if (tracker.finalized || this.verbosity === "quiet") return;

    if (opts.immediate) {
      if (tracker.timer !== null) {
        clearTimeout(tracker.timer);
        tracker.timer = null;
      }
      tracker.lastFlushAtMs = this.nowMs();
      void this.enqueue(() => this.flushProgressCard(tracker, false));
      return;
    }

    const nowMs = this.nowMs();
    const elapsedMs = nowMs - tracker.lastFlushAtMs;
    if (elapsedMs >= this.progressThrottleMs) {
      if (tracker.timer !== null) {
        clearTimeout(tracker.timer);
        tracker.timer = null;
      }
      tracker.lastFlushAtMs = nowMs;
      void this.enqueue(() => this.flushProgressCard(tracker, false));
      return;
    }

    if (tracker.timer !== null) return;
    const waitMs = Math.max(1, this.progressThrottleMs - elapsedMs);
    const timer = setTimeout(() => {
      tracker.timer = null;
      if (tracker.finalized || this.verbosity === "quiet") return;
      tracker.lastFlushAtMs = this.nowMs();
      void this.enqueue(() => this.flushProgressCard(tracker, false));
    }, waitMs);
    timer.unref?.();
    tracker.timer = timer;
  }

  private finalizeProgressCard(
    tracker: ProgressCardTracker,
    opts: { finalStatus?: TaskStatus | null; finalSummary?: WaveSummary | null },
  ): void {
    if (tracker.finalized) return;
    tracker.finalized = true;
    tracker.finalStatus = opts.finalStatus ?? null;
    tracker.finalSummary = opts.finalSummary ?? null;
    if (tracker.timer !== null) {
      clearTimeout(tracker.timer);
      tracker.timer = null;
    }
    this.progressCards.delete(tracker.key);
    void this.enqueue(() => this.flushProgressCard(tracker, true));
  }

  private renderProgressCardHtml(tracker: ProgressCardTracker, isFinal: boolean): string {
    return tracker.kind === "wave"
      ? this.renderWaveProgressHtml(tracker, isFinal)
      : this.renderStandaloneTaskProgressHtml(tracker, isFinal);
  }

  private renderStandaloneTaskProgressHtml(tracker: ProgressCardTracker, isFinal: boolean): string {
    const t = this.i18n;
    const task = (tracker.taskId !== null ? this.safeGetTask(tracker.taskId) : null) ?? tracker.taskMeta;
    const live = tracker.liveByTask.get(task.id);
    const approvalOverride = tracker.approvalOverrides.get(task.id);
    const effectiveStatus: TaskStatus = isFinal
      ? (tracker.finalStatus ?? task.status)
      : (task.status === "in_progress" || task.status === "waiting_approval") && approvalOverride !== undefined
        ? approvalOverride
        : task.status;

    const icon = taskStatusIcon(effectiveStatus);
    const statusLabel = formatTaskStatusLabel(effectiveStatus, t);
    const safeSlug = escapeHtml(redactSecrets(task.projectSlug, this.secrets));
    const safeId = escapeHtml(redactSecrets(task.id, this.secrets));
    const safeTitle = escapeHtml(compactSummary(redactSecrets(task.title, this.secrets), 120).text);
    const startSec = task.startedAt ?? live?.startedAt ?? tracker.startedAt;
    const endSec = isFinal && task.completedAt !== null ? task.completedAt : this.now();
    const elapsed = formatProgressElapsed(endSec - startSec);

    const lines: string[] = [
      `${icon} <b>${escapeHtml(statusLabel)}</b> (${safeSlug}) · <code>${safeId}</code>`,
    ];
    if (safeTitle.length > 0) {
      lines.push(safeTitle);
    }
    if (isFinal) {
      lines.push(`${escapeHtml(t.progressElapsed)}: ${elapsed}`);
    } else {
      const phase = live?.phase ?? null;
      if (phase !== null && phase.length > 0) {
        lines.push(
          `${escapeHtml(t.progressPhase)}: <code>${escapeHtml(redactSecrets(phase, this.secrets))}</code> · ${escapeHtml(t.progressElapsed)}: ${elapsed}`,
        );
      } else {
        lines.push(`${escapeHtml(t.progressElapsed)}: ${elapsed}`);
      }
      if (live?.lastTool) {
        const safeTool = escapeHtml(compactSummary(redactSecrets(live.lastTool, this.secrets), 100).text);
        if (safeTool.length > 0) {
          lines.push(`🔧 ${escapeHtml(t.progressLastTool)}: <code>${safeTool}</code>`);
        }
      }
    }
    return truncateHtml(lines.join("\n"), TELEGRAM_HARD_LIMIT);
  }

  private renderWaveProgressHtml(tracker: ProgressCardTracker, isFinal: boolean): string {
    const t = this.i18n;
    const waveId = tracker.waveId ?? tracker.taskMeta.waveId ?? "wave";
    const dbSummary = isFinal && tracker.finalSummary !== null
      ? tracker.finalSummary
      : this.safeGetWaveSummary(waveId);
    const summary: WaveSummary =
      dbSummary !== null && dbSummary.total > 0
        ? dbSummary
        : {
            waveId,
            total: 1,
            counts: {
              todo: 0,
              ready: 0,
              in_progress: isFinal ? 0 : 1,
              waiting_approval: 0,
              blocked: 0,
              done: isFinal ? 1 : 0,
              failed: 0,
              cancelled: 0,
            },
            finished: isFinal,
            allDone: isFinal,
            tasks: [tracker.taskMeta],
          };

    const effectiveStatusOf = (task: TaskRecord): TaskStatus => {
      if (isFinal) return task.status;
      const override = tracker.approvalOverrides.get(task.id);
      if ((task.status === "in_progress" || task.status === "waiting_approval") && override !== undefined) {
        return override;
      }
      return task.status;
    };

    const safeWaveId = escapeHtml(redactSecrets(summary.waveId, this.secrets));
    const doneCount = summary.counts.done;
    const bar = formatProgressBar(doneCount, summary.total);
    const header = isFinal
      ? `🏁 <b>${escapeHtml(t.wave)} ${safeWaveId}</b> [${doneCount}/${summary.total}] ${bar} · ${escapeHtml(t.progressFinished)}`
      : `⏳ <b>${escapeHtml(t.wave)} ${safeWaveId}</b> [${doneCount}/${summary.total}] ${bar}`;

    const lines: string[] = [header];
    const nowSec = this.now();

    const appendTaskRow = (task: TaskRecord): void => {
      const status = effectiveStatusOf(task);
      const icon = taskStatusIcon(status);
      const safeId = escapeHtml(redactSecrets(task.id, this.secrets));
      const safeTitle = escapeHtml(compactSummary(redactSecrets(task.title, this.secrets), 55).text);
      if (!isFinal && (status === "in_progress" || status === "waiting_approval")) {
        const live = tracker.liveByTask.get(task.id);
        const elapsed = formatProgressElapsed(nowSec - (task.startedAt ?? live?.startedAt ?? tracker.startedAt));
        const phasePart = live?.phase
          ? ` · <code>${escapeHtml(redactSecrets(live.phase, this.secrets))}</code>`
          : "";
        const waitingPart =
          status === "waiting_approval" ? ` · ${escapeHtml(t.statusWaitingApproval)}` : "";
        lines.push(`${icon} <code>${safeId}</code> ${safeTitle}${phasePart}${waitingPart} · ${elapsed}`);
        if (live?.lastTool) {
          const safeTool = escapeHtml(compactSummary(redactSecrets(live.lastTool, this.secrets), 90).text);
          if (safeTool.length > 0) {
            lines.push(`   🔧 <code>${safeTool}</code>`);
          }
        }
      } else {
        lines.push(`${icon} <code>${safeId}</code> ${safeTitle}`);
      }
    };

    if (summary.tasks.length <= MAX_WAVE_DETAIL_TASKS) {
      for (const task of summary.tasks) {
        appendTaskRow(task);
      }
    } else {
      lines.push(summary.tasks.map((task) => taskStatusIcon(effectiveStatusOf(task))).join(""));
      const highlighted = summary.tasks.filter((task) => {
        const st = effectiveStatusOf(task);
        return st === "in_progress" || st === "waiting_approval" || st === "blocked" || st === "failed";
      });
      for (const task of highlighted.slice(0, 8)) {
        appendTaskRow(task);
      }
    }

    if (isFinal) {
      const elapsed = formatProgressElapsed(nowSec - tracker.startedAt);
      const footer = formatTemplate(t.waveFinished, {
        waveId: redactSecrets(summary.waveId, this.secrets),
        done: summary.counts.done,
        failed: summary.counts.failed,
        cancelled: summary.counts.cancelled,
      });
      lines.push(`${escapeHtml(footer)} · ${escapeHtml(t.progressElapsed)}: ${elapsed}`);
    }

    return truncateHtml(lines.join("\n"), TELEGRAM_HARD_LIMIT);
  }

  private async flushProgressCard(tracker: ProgressCardTracker, isFinal: boolean): Promise<void> {
    if (!isFinal && (tracker.finalized || this.verbosity === "quiet")) return;
    const chatId = tracker.chatId ?? this.resolveChatId();
    if (chatId === null) {
      if (!isFinal) this.logNoChatIdOnce();
      return;
    }

    const html = this.renderProgressCardHtml(tracker, isFinal);
    if (tracker.messageId === null) {
      if (isFinal) return; // Never post a brand-new progress card only on finalization.
      const sentId = await this.apiSendMessage(chatId, html);
      if (sentId !== null) {
        tracker.chatId = chatId;
        tracker.messageId = sentId;
        tracker.lastSentHtml = html;
      }
      return;
    }

    if (html === tracker.lastSentHtml) return;
    const edited = await this.apiEditMessageText(chatId, tracker.messageId, html);
    if (edited) {
      tracker.lastSentHtml = html;
    }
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
        // Retry ONCE as plain text with tags stripped and entities decoded.
        try {
          const message = await this.callWithRetry(() =>
            this.bot.api.sendMessage(
              chatId,
              truncate(toPlainTextFallback(html), TELEGRAM_HARD_LIMIT),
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

  private async apiEditMessageText(
    chatId: number,
    messageId: number,
    html: string,
    extra?: { replyMarkup?: InlineKeyboardMarkup },
  ): Promise<boolean> {
    try {
      await this.callWithRetry(() =>
        this.bot.api.editMessageText(chatId, messageId, html, {
          parse_mode: "HTML",
          ...(extra?.replyMarkup !== undefined ? { reply_markup: extra.replyMarkup } : {}),
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400) {
        // The message already shows the desired text: treat it as success
        // (no plain-text retry, no log).
        if (isNotModifiedError(err)) return true;
        try {
          await this.callWithRetry(() =>
            this.bot.api.editMessageText(
              chatId,
              messageId,
              truncate(toPlainTextFallback(html), TELEGRAM_HARD_LIMIT),
              extra?.replyMarkup !== undefined ? { reply_markup: extra.replyMarkup } : undefined,
            ),
          );
          return true;
        } catch (retryErr) {
          if (retryErr instanceof GrammyError && retryErr.error_code === 400 && isNotModifiedError(retryErr)) {
            return true;
          }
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
        notices.push(formatTemplate(this.i18n.attachmentNotSent, { name: base, reason: check.reason }));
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
        notices.push(formatTemplate(this.i18n.attachmentNotSent, { name: base, reason: describeError(err) }));
      }
    }
    if (notices.length > 0) await this.deliverChunkedText(notices.join("\n"));
  }

  /**
   * Writes redacted plain text to a temp file under `<home>/tmp/` and sends it
   * as a Telegram document with the given filename and optional caption. The
   * temp file is always removed afterwards. Never throws.
   */
  private async deliverNamedDocument(
    chatId: number,
    filename: string,
    plain: string,
    caption?: string,
  ): Promise<boolean> {
    const tmpDir = path.join(path.dirname(this.inboxDir), "tmp");
    const safeName = sanitiseFilename(filename);
    const tempName = `${utcTimestamp(this.now())}-${Math.random().toString(16).slice(2, 10)}-${safeName}`;
    const tempPath = path.join(tmpDir, tempName);
    try {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(tempPath, plain, { mode: 0o600 });
      const bytes = readFileSync(tempPath);
      await this.callWithRetry(() =>
        this.bot.api.sendDocument(chatId, new InputFile(bytes, safeName), {
          caption: truncate(caption ?? plain, DOCUMENT_CAPTION_CHARS),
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
   * longMessages "document" (spec §3.3): writes the redacted plain text to a
   * temp .md under `<home>/tmp/` and sends it as one document with a short
   * caption. The temp file is removed even when the send fails. Never throws.
   */
  private async deliverAsMarkdownDocument(chatId: number, plain: string): Promise<boolean> {
    const name = `${utcTimestamp(this.now())}-${Math.random().toString(16).slice(2, 10)}.md`;
    return await this.deliverNamedDocument(chatId, name, plain, truncate(plain, DOCUMENT_CAPTION_CHARS));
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

  private async deliverFormattedCard(
    card: FormattedTelegramCard,
    options?: { replyToMessageId?: number; chatId?: number },
  ): Promise<boolean> {
    const result = await this.deliverFormattedCardWithId(card, options);
    return result.ok;
  }

  private async deliverFormattedCardWithId(
    card: FormattedTelegramCard,
    options?: { replyToMessageId?: number; chatId?: number },
  ): Promise<{ ok: boolean; lastMessageId: number | null }> {
    const chatId = options?.chatId ?? this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return { ok: false, lastMessageId: null };
    }
    const safe = redactSecrets(card.text, this.secrets);
    if (card.isHtml) {
      const clamped = truncateHtml(safe, TELEGRAM_HARD_LIMIT);
      const sent = await this.apiSendMessage(chatId, clamped, {
        ...(options?.replyToMessageId !== undefined ? { replyToMessageId: options.replyToMessageId } : {}),
        ...(card.replyMarkup !== undefined ? { replyMarkup: card.replyMarkup } : {}),
      });
      return { ok: sent !== null, lastMessageId: sent };
    }
    if (
      card.replyMarkup === undefined &&
      this.longMessages === "document" &&
      markdownToTelegramHtml(safe).length > LONG_MESSAGE_CHAR_LIMIT
    ) {
      const ok = await this.deliverAsMarkdownDocument(chatId, safe);
      return { ok, lastMessageId: null };
    }
    const chunks = renderMarkdownChunks(safe);
    let allSent = true;
    let lastMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const html = chunks[i] as string;
      const isLast = i === chunks.length - 1;
      const extra: { replyToMessageId?: number; replyMarkup?: InlineKeyboard } = {};
      if (i === 0 && options?.replyToMessageId !== undefined) extra.replyToMessageId = options.replyToMessageId;
      if (isLast && card.replyMarkup !== undefined) extra.replyMarkup = card.replyMarkup;
      const sent = await this.apiSendMessage(chatId, html, Object.keys(extra).length > 0 ? extra : undefined);
      if (sent === null) allSent = false;
      else lastMessageId = sent;
    }
    return { ok: allSent, lastMessageId };
  }

  private async deliverChunkedText(
    text: string,
    options?: { replyToMessageId?: number; chatId?: number },
  ): Promise<boolean> {
    return await this.deliverFormattedCard({ text, isHtml: false }, options);
  }

  private stripDuplicateSupervisorReason(reason: string, supervisorReason: string): string {
    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0 || supervisorReason.length === 0) return trimmedReason;
    const prefix = `Escalated by hub (${supervisorReason})`;
    if (trimmedReason === prefix) return "";
    if (trimmedReason.startsWith(`${prefix} · `)) {
      return trimmedReason.slice(prefix.length + 3).trim();
    }
    return trimmedReason;
  }

  private async deliverApprovalPrompt(approval: HubApprovalPending): Promise<boolean> {
    const chatId = this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return false;
    }
    const t = this.i18n;
    const id = approval.approvalId;
    const safeTitle = redactSecrets(approval.title, this.secrets);
    const safePreview = redactSecrets(approval.preview, this.secrets);
    const distinctPreview = dedupeApprovalPreview(safeTitle, safePreview);
    const smartTitle = formatSmartCommandPreview(safeTitle);
    const smartPreview = formatSmartCommandPreview(distinctPreview);
    const safeSupervisorReason =
      typeof approval.supervisorReason === "string" && approval.supervisorReason.trim().length > 0
        ? redactSecrets(approval.supervisorReason.trim(), this.secrets)
        : "";
    const scopeLine = approval.taskId === null
      ? `${t.approvalScope}: ${t.approvalScopeHubTurn}`
      : `${t.approvalScope}: ${formatTemplate(t.approvalScopeTask, { taskId: escapeHtml(approval.taskId) })}`;
    const lines = [t.approvalRequired];
    if (safeSupervisorReason.length > 0) {
      lines.push(`<b>${escapeHtml(t.approvalSupervisor)}:</b> ${escapeHtml(safeSupervisorReason)}`);
    }
    lines.push(scopeLine);
    lines.push(`${t.approvalTool}: ${escapeHtml(smartTitle)}`);
    if (approval.reason) {
      const cleanedReason = this.stripDuplicateSupervisorReason(
        redactSecrets(approval.reason, this.secrets),
        safeSupervisorReason,
      );
      if (cleanedReason.length > 0) {
        lines.push(`${t.approvalReason}: ${escapeHtml(cleanedReason)}`);
      }
    }
    if (approval.suggestedRule) {
      lines.push(`${t.approvalRule}: ${escapeHtml(redactSecrets(formatPermissionRuleLabel(approval.suggestedRule), this.secrets))}`);
    }
    if (smartPreview.length > 0) {
      lines.push(`<pre><code>${formatApprovalPreview(smartPreview, this.verbosity, t)}</code></pre>`);
    }
    lines.push(`ID: ${escapeHtml(id)} · ${t.approvalTerminal}: /approve ${escapeHtml(id)} | /deny ${escapeHtml(id)}`);
    const text = lines.join("\n");
    const isTask = approval.taskId !== null;
    const rule = approval.suggestedRule ?? null;
    const canAlways = rule !== null && rule.sessionOnly !== true;
    const sessionLabel = isTask ? t.btnTask : t.btnSession;
    const keyboard = rule !== null
      ? canAlways
        ? new InlineKeyboard()
            .text(t.btnOnce, `approve_once:${id}`)
            .text(sessionLabel, `approve_session:${id}`)
            .row()
            .text(t.btnAlways, `approve_always:${id}`)
            .text(t.btnDeny, `deny:${id}`)
        : new InlineKeyboard()
            .text(t.btnOnce, `approve_once:${id}`)
            .text(sessionLabel, `approve_session:${id}`)
            .row()
            .text(t.btnDeny, `deny:${id}`)
      : new InlineKeyboard()
          .text(t.btnApproveOnce, `approve:${id}`)
          .text(t.btnDeny, `deny:${id}`);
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
    while (this.promptMessages.size > MAX_TRACKED_PROMPT_MESSAGES) {
      const oldest = this.promptMessages.keys().next().value;
      if (oldest === undefined) break;
      this.promptMessages.delete(oldest);
    }
    return true;
  }

  private async deliverTaskQuestion(taskId: string, question: string): Promise<boolean> {
    const chatId = this.resolveChatId();
    if (chatId === null) {
      this.logNoChatIdOnce();
      return false;
    }
    const safeQuestion = redactSecrets(question, this.secrets);
    const card = formatTelegramTaskQuestionCard(
      taskId,
      safeQuestion,
      this.verbosity,
      (id) => this.safeGetTask(id),
      this.language,
    );
    const delivered = await this.deliverFormattedCardWithId(card, { chatId });
    if (!delivered.ok || delivered.lastMessageId === null) return false;
    // Record the question message so replies to it can be routed back to the task.
    insertTaskEvent(this.db, taskId, BLOCKED_QUESTION_EVENT, { chatId, messageId: delivered.lastMessageId }, this.now());
    return true;
  }

  /** Appends a status line to a stored prompt message and explicitly clears the inline keyboard. */
  private async editPromptMessage(
    approvalId: string,
    appendText: string,
    options?: { skipIfResolved?: boolean },
  ): Promise<void> {
    const stored = this.promptMessages.get(approvalId);
    if (stored === undefined) return;
    if (options?.skipIfResolved && stored.resolved) return;
    stored.resolved = true;
    const suffix = escapeHtml(appendText);
    const maxBase = Math.max(0, TELEGRAM_HARD_LIMIT - 1 - suffix.length);
    const newText = truncateHtml(stored.text, maxBase) + suffix;
    // Explicitly pass an empty inline_keyboard so Telegram removes the buttons.
    const edited = await this.apiEditMessageText(stored.chatId, stored.messageId, newText, {
      replyMarkup: { inline_keyboard: [] },
    });
    if (edited) stored.text = newText;
  }

  /** Formats the localized status suffix appended to an approval prompt once resolved. */
  private formatResolvedSuffix(
    event: Extract<HubEvent, { type: "approval_resolved" }>,
  ): string {
    const t = this.i18n;
    const isTask = event.taskId !== null;
    const by = event.resolvedBy.trim().toLowerCase();
    if (by === "telegram") {
      if (!event.allowed) return `\n\n${t.resolvedDenied}`;
      if (event.scope === "session") return `\n\n${isTask ? t.resolvedTask : t.resolvedSession}`;
      if (event.scope === "always") return `\n\n${t.resolvedAlways}`;
      return `\n\n${t.resolvedApproved}`;
    }
    if (by === "timeout") {
      return `\n\n${t.resolvedTimedOut}`;
    }
    if (by === "system") {
      return `\n\n${t.resolvedCancelled}`;
    }
    const sourceLabel =
      by === "cli"
        ? "CLI"
        : by === "web"
          ? "Web"
          : redactSecrets(event.resolvedBy.trim() || "external", this.secrets);
    const template = !event.allowed
      ? t.resolvedDeniedVia
      : event.scope === "session"
        ? isTask
          ? t.resolvedTaskVia
          : t.resolvedSessionVia
        : event.scope === "always"
          ? t.resolvedAlwaysVia
          : t.resolvedApprovedVia;
    return `\n\n${formatTemplate(template, { source: sourceLabel })}`;
  }

  /** Clears inline buttons and appends the localized status when an approval settles. */
  private handleApprovalResolved(
    event: Extract<HubEvent, { type: "approval_resolved" }>,
  ): void {
    const stored = this.promptMessages.get(event.approvalId);
    if (stored !== undefined) {
      if (stored.resolved) return;
      stored.resolved = true;
      const suffix = this.formatResolvedSuffix(event);
      void this.enqueue(() => this.editPromptMessage(event.approvalId, suffix));
      return;
    }
    // If the prompt send is still queued/in-flight, queue a guarded cleanup
    // behind it; if no prompt was ever sent to Telegram this is a clean no-op.
    const suffix = this.formatResolvedSuffix(event);
    void this.enqueue(() =>
      this.editPromptMessage(event.approvalId, suffix, { skipIfResolved: true }),
    );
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
        await ctx.reply(redactSecrets(this.i18n.nonTextHint, this.secrets));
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
    const commandMatch = /^\/([A-Za-z][A-Za-z0-9_]*)(?:@(\S+))?/.exec(text);
    if (commandMatch !== null) {
      const name = commandMatch[1] as string;
      const target = commandMatch[2];
      if (target !== undefined) {
        const username = this.bot.botInfo?.username;
        if (username === undefined || target.toLowerCase() !== username.toLowerCase()) return;
      }
      const lower = name.toLowerCase();
      const rest = text.slice(commandMatch[0].length).trim();

      // Mobile task/wave inspection commands render rich HTML cards + inline buttons.
      if (chatId !== undefined) {
        if (lower === "task") {
          await this.handleMobileTaskCommand(chatId, rest);
          return;
        }
        const taskDeepLink = /^task_(t_[A-Za-z0-9_]+)$/i.exec(name);
        if (taskDeepLink !== null) {
          await this.handleMobileTaskCommand(chatId, taskDeepLink[1]!);
          return;
        }
        if (lower === "wave") {
          await this.handleMobileWaveCommand(chatId, rest);
          return;
        }
        const waveDeepLink = /^wave_([A-Za-z0-9._-]+)$/i.exec(name);
        if (waveDeepLink !== null) {
          await this.handleMobileWaveCommand(chatId, waveDeepLink[1]!);
          return;
        }
        if (lower === "update" && (this.deps.checkUpdate !== undefined || this.deps.runUpdate !== undefined)) {
          await this.handleMobileUpdateCommand(chatId, rest);
          return;
        }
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
          const t = this.i18n;
          unblockTask(this.db, taskId, text, "telegram", this.now());
          this.deps.wakeDispatcher?.();
          await ctx.reply(redactSecrets(formatTemplate(t.taskUnblocked, { taskId }), this.secrets));
          void this.enqueue(async () => {
            const html = escapeHtml(`${reply.text ?? t.taskQuestionFallback}\n\n${t.answeredFromTelegram}`);
            await this.apiEditMessageText(chatId, reply.message_id, html);
          });
          return;
        }
        const status = task?.status ?? "unknown";
        await ctx.reply(redactSecrets(formatTemplate(this.i18n.replyIgnored, { taskId, status }), this.secrets));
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
      await ctx.reply(redactSecrets(this.i18n.nonTextHint, this.secrets));
      return;
    }
    if (!this.deps.transcribeVoice) {
      await ctx.reply(redactSecrets(this.i18n.voiceUnavailable, this.secrets));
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
        await ctx.reply(
          redactSecrets(`${formatTemplate(this.i18n.voiceFailed, { error: result.error })}${hint}`, this.secrets),
        );
        return;
      }
      const transcript = result.text.trim();
      await ctx.reply(redactSecrets(`🎙 ${transcript}`, this.secrets));
      await this.routeIncomingText(ctx, message, transcript);
    } catch (err) {
      this.log(redactSecrets(`telegram voice handler error: ${describeError(err)}`, this.secrets));
      await ctx.reply(
        redactSecrets(formatTemplate(this.i18n.voiceFailed, { error: describeError(err) }), this.secrets),
      );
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
    return formatTemplate(this.i18n.fileTooLarge, { name, size: formatBytes(size), limit });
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
        await ctx.reply(redactSecrets(this.i18n.nonTextHint, this.secrets));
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
        await ctx.reply(
          redactSecrets(formatTemplate(this.i18n.attachmentNotSaved, { name: base, reason: describeError(err) }), this.secrets),
        );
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

  /** Handles `/task <id>` and `/task_<id>` with a rich HTML card + inline buttons. */
  private async handleMobileTaskCommand(chatId: number, rawArg: string): Promise<void> {
    const t = this.i18n;
    const taskId = rawArg.split(/\s+/)[0]?.trim() ?? "";
    if (taskId.length === 0) {
      await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.taskUsage)));
      return;
    }
    const task = this.safeGetTask(taskId);
    if (task === null) {
      await this.enqueue(() =>
        this.apiSendMessage(
          chatId,
          escapeHtml(redactSecrets(formatTemplate(t.taskNotFound, { taskId }), this.secrets)),
        ),
      );
      return;
    }
    const card = formatTaskInspectCard(task, this.db, this.secrets, t, this.now());
    await this.enqueue(() => this.deliverFormattedCard(card, { chatId }));
  }

  /** Handles `/wave <id>` and `/wave_<id>` with a rich HTML wave card + inline buttons. */
  private async handleMobileWaveCommand(chatId: number, rawArg: string): Promise<void> {
    const t = this.i18n;
    const waveId = rawArg.split(/\s+/)[0]?.trim() ?? "";
    if (waveId.length === 0) {
      const waves = listWaves(this.db).slice(0, 8);
      if (waves.length === 0) {
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.noWavesFound)));
        return;
      }
      const lines = waves.map(
        (w) =>
          `🏁 <b>${escapeHtml(w.waveId)}</b> — ✅ ${w.counts.done}/${w.total}` +
          (w.counts.failed > 0 ? ` · ❌ ${w.counts.failed}` : "") +
          (w.counts.blocked > 0 ? ` · ❓ ${w.counts.blocked}` : "") +
          ` · /wave_${escapeHtml(w.waveId)}`,
      );
      await this.enqueue(() => this.apiSendMessage(chatId, truncateHtml(lines.join("\n"), TELEGRAM_HARD_LIMIT)));
      return;
    }
    const wave = getWaveSummary(this.db, waveId);
    if (wave.total === 0) {
      await this.enqueue(() =>
        this.apiSendMessage(
          chatId,
          escapeHtml(redactSecrets(formatTemplate(t.waveNotFound, { waveId }), this.secrets)),
        ),
      );
      return;
    }
    const card = formatWaveInspectCard(wave, this.secrets, t);
    await this.enqueue(() => this.deliverFormattedCard(card, { chatId }));
  }

  /** Handles `/update` (check + inline install button) and `/update now` (safe install + deferred restart). */
  private async handleMobileUpdateCommand(chatId: number, rawArg: string): Promise<void> {
    const t = this.i18n;
    const sub = rawArg.trim().toLowerCase();

    if (sub.length === 0 || sub === "check") {
      if (!this.deps.checkUpdate) {
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.toastUpdateUnavailable)));
        return;
      }
      let check: UpdateCheckResult | null;
      try {
        check = await this.deps.checkUpdate();
      } catch {
        check = null;
      }
      if (check === null) {
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.updateCheckFailed)));
        return;
      }
      if (!check.updateAvailable) {
        const text = formatTemplate(t.updateUpToDate, { version: check.current });
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(text)));
        return;
      }
      const text = formatTemplate(t.updateAvailable, {
        current: check.current,
        latest: check.latest,
      });
      const kb = new InlineKeyboard().text(
        formatTemplate(t.btnInstallUpdate, { version: check.latest }),
        "update_install",
      );
      await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(text), { replyMarkup: kb }));
      return;
    }

    if (sub === "now" || sub === "install" || sub === "now --force") {
      await this.executeTelegramUpdateInstall(chatId, { force: sub === "now --force" });
      return;
    }

    await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.updateUsage)));
  }

  /** Installs an update via the safe flow, waits for delivery of the restart notice, then triggers deferred restart. */
  private async executeTelegramUpdateInstall(
    chatId: number,
    opts?: { force?: boolean },
  ): Promise<void> {
    const t = this.i18n;
    if (!this.deps.runUpdate) {
      await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.toastUpdateUnavailable)));
      return;
    }
    if (this.updateInstallInFlight) {
      await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.toastUpdateInProgress)));
      return;
    }
    this.updateInstallInFlight = true;
    try {
      let outcome: HubUpdateOutcome;
      try {
        outcome = await this.deps.runUpdate({ force: opts?.force });
      } catch (err) {
        const msg = formatTemplate(t.updateFailed, {
          error: redactSecrets(describeError(err), this.secrets),
        });
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(msg)));
        return;
      }
      if (outcome.alreadyInProgress) {
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.toastUpdateInProgress)));
        return;
      }
      if (outcome.status === "up-to-date") {
        const text = formatTemplate(t.updateUpToDate, { version: outcome.current });
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(text)));
        return;
      }
      if (outcome.status === "source-manual") {
        const msg = outcome.hint ? `${outcome.message}\n${outcome.hint}` : outcome.message;
        await this.enqueue(() =>
          this.apiSendMessage(chatId, escapeHtml(redactSecrets(`ℹ️ ${msg}`, this.secrets))),
        );
        return;
      }
      if (!outcome.ok) {
        const detail = outcome.hint ? `${outcome.message}\n${outcome.hint}` : outcome.message;
        const text = formatTemplate(t.updateFailed, {
          error: redactSecrets(detail, this.secrets),
        });
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(text)));
        return;
      }
      if (outcome.status === "upgraded") {
        const to = outcome.target ?? outcome.latest ?? outcome.current;
        const notice = formatTemplate(t.updateRestarting, { from: outcome.current, to });
        await this.enqueue(() =>
          this.apiSendMessage(chatId, escapeHtml(redactSecrets(notice, this.secrets))),
        );
        try {
          this.deps.orchestrator.postSystemMessage(
            `⏳ Updating Herald v${outcome.current} -> v${to} — restarting daemon…`,
            { excludeSource: "telegram" },
          );
        } catch {
          // Best-effort mirror to hub.db/TUI.
        }
        outcome.triggerRestart?.();
        return;
      }
      await this.enqueue(() =>
        this.apiSendMessage(chatId, escapeHtml(redactSecrets(outcome.message, this.secrets))),
      );
    } finally {
      this.updateInstallInFlight = false;
    }
  }

  /** Handles the owner-only `update_install` inline button callback. */
  private async handleUpdateInstallCallback(ctx: Context): Promise<void> {
    const t = this.i18n;
    if (!this.deps.runUpdate) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastUpdateUnavailable }));
      return;
    }
    if (this.updateInstallInFlight) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastUpdateInProgress }));
      return;
    }
    await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastUpdating }));
    const chatId = ctx.callbackQuery?.message?.chat.id ?? this.resolveChatId();
    const msgId = ctx.callbackQuery?.message?.message_id;
    const origText =
      ctx.callbackQuery?.message && "text" in ctx.callbackQuery.message
        ? ctx.callbackQuery.message.text
        : undefined;
    if (chatId !== null && msgId !== undefined) {
      await this.enqueue(async () => {
        if (origText) {
          await this.apiEditMessageText(
            chatId,
            msgId,
            escapeHtml(`${origText}\n\n${t.updateInstallingSuffix}`),
            { replyMarkup: { inline_keyboard: [] } },
          );
        } else {
          try {
            await this.callWithRetry(() =>
              this.bot.api.editMessageReplyMarkup(chatId, msgId, {
                reply_markup: { inline_keyboard: [] },
              }),
            );
          } catch {
            // Best-effort button removal.
          }
        }
      });
    }
    if (chatId !== null) {
      await this.executeTelegramUpdateInstall(chatId);
    }
  }

  /** Resolves redacted diff text, commits, and dirty files from DB snapshot or live worktree. */
  private async loadTaskDiffData(task: TaskRecord): Promise<{
    diff: string;
    commits: string[];
    dirtyFiles: string[];
    branch: string | null;
  }> {
    let diff = task.finalDiff ?? "";
    let commits = [...task.finalCommits];
    let dirtyFiles: string[] = [];
    let branch = task.branchName;

    if (diff.trim().length === 0 && this.deps.getTaskDiff !== undefined) {
      try {
        const snap = await this.deps.getTaskDiff(task);
        if (snap.available) {
          if (snap.diff.trim().length > 0) diff = snap.diff;
          if (commits.length === 0 && snap.commits.length > 0) commits = snap.commits;
          dirtyFiles = snap.dirtyFiles;
          if (!branch && snap.branch) branch = snap.branch;
        }
      } catch {
        // Best-effort live diff fallback.
      }
    }

    return {
      diff: redactSecrets(diff, this.secrets),
      commits: commits.map((c) => redactSecrets(c, this.secrets)),
      dirtyFiles: dirtyFiles.map((f) => redactSecrets(f, this.secrets)),
      branch: branch ? redactSecrets(branch, this.secrets) : null,
    };
  }

  /** Handles inline buttons on task/wave cards (Report, Diff, Send .diff, Timeline, Retry, Inspect). */
  private async handleTaskActionCallback(
    ctx: Context,
    action: "task_report" | "task_diff" | "task_diff_file" | "task_timeline" | "task_retry" | "task_inspect",
    taskId: string,
  ): Promise<void> {
    const t = this.i18n;
    const chatId = ctx.callbackQuery?.message?.chat.id ?? this.resolveChatId();
    const task = this.safeGetTask(taskId);
    if (task === null) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastTaskNotFound }));
      return;
    }

    if (action === "task_retry") {
      try {
        retryTask(this.db, taskId, "telegram", this.now());
      } catch {
        await this.callWithRetry(() =>
          ctx.answerCallbackQuery({ text: formatTemplate(t.toastCannotRetry, { status: task.status }) }),
        );
        return;
      }
      this.deps.wakeDispatcher?.();
      await this.callWithRetry(() =>
        ctx.answerCallbackQuery({ text: formatTemplate(t.toastTaskRetried, { taskId }) }),
      );
      const msgId = ctx.callbackQuery?.message?.message_id;
      if (chatId !== null) {
        void this.enqueue(async () => {
          if (msgId !== undefined) {
            try {
              const updatedKb = buildTaskCardKeyboard(taskId, { showRetry: false, t });
              await this.callWithRetry(() =>
                this.bot.api.editMessageReplyMarkup(chatId, msgId, { reply_markup: updatedKb }),
              );
            } catch {
              // Best-effort button update.
            }
          }
          await this.apiSendMessage(
            chatId,
            escapeHtml(redactSecrets(formatTemplate(t.taskRetriedNotice, { taskId }), this.secrets)),
          );
        });
      }
      return;
    }

    if (chatId === null) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastError }));
      return;
    }

    if (action === "task_inspect") {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingReport }));
      const card = formatTaskInspectCard(task, this.db, this.secrets, t, this.now());
      await this.enqueue(() => this.deliverFormattedCard(card, { chatId }));
      return;
    }

    if (action === "task_report") {
      const events = listTaskEvents(this.db, taskId);
      const attempts = listTaskAttempts(this.db, taskId);
      const md = redactSecrets(formatTaskMarkdownReport(task, events, attempts, this.now()), this.secrets);
      const html = markdownToTelegramHtml(md);
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingReport }));
      if (md.length > REPORT_DOCUMENT_THRESHOLD || html.length > REPORT_DOCUMENT_THRESHOLD) {
        const caption = redactSecrets(`${task.title} (${task.id})`, this.secrets);
        await this.enqueue(() => this.deliverNamedDocument(chatId, `${task.id}-report.md`, md, caption));
      } else {
        await this.enqueue(() => this.apiSendMessage(chatId, html));
      }
      return;
    }

    if (action === "task_diff") {
      const data = await this.loadTaskDiffData(task);
      const stat = parseDiffStat(data.diff);
      if (
        stat.files.length === 0 &&
        data.commits.length === 0 &&
        data.dirtyFiles.length === 0 &&
        data.diff.trim().length === 0
      ) {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastNoDiff }));
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.noDiffRecorded)));
        return;
      }
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingDiff }));
      const headerLines = [`<b>${escapeHtml(t.diffHeader)}</b> · <code>${escapeHtml(task.id)}</code>`];
      const meta: string[] = [];
      if (stat.files.length > 0) {
        meta.push(`📁 ${stat.files.length} ${escapeHtml(t.filesLabel)} (+${stat.totalAdded}/-${stat.totalRemoved})`);
      }
      if (data.commits.length > 0) {
        meta.push(`📝 ${data.commits.length} ${escapeHtml(t.commitsLabel)}`);
      }
      if (data.branch) {
        meta.push(`<code>${escapeHtml(data.branch)}</code>`);
      }
      if (meta.length > 0) headerLines.push(meta.join(" · "));

      const sections: string[] = [];
      if (data.commits.length > 0) {
        const shownCommits = data.commits.slice(0, 10).map(formatCommitHtml);
        if (data.commits.length > 10) shownCommits.push(`• … (+${data.commits.length - 10})`);
        sections.push(`<b>${escapeHtml(t.commitsLabel)}:</b>\n${shownCommits.join("\n")}`);
      }
      if (stat.files.length > 0) {
        const shownFiles = stat.files
          .slice(0, 25)
          .map((f) => `• <code>${escapeHtml(f.path)}</code> (+${f.added}/-${f.removed})`);
        if (stat.files.length > 25) shownFiles.push(`• … (+${stat.files.length - 25})`);
        sections.push(`<b>${escapeHtml(t.filesLabel)}:</b>\n${shownFiles.join("\n")}`);
      }
      if (data.dirtyFiles.length > 0) {
        const shownDirty = data.dirtyFiles.slice(0, 10).map((f) => `• <code>${escapeHtml(f)}</code>`);
        sections.push(`<b>Dirty:</b>\n${shownDirty.join("\n")}`);
      }

      const baseHtml = headerLines.join("\n");
      const detailHtml = sections.join("\n\n");
      let fullHtml = baseHtml;
      if (detailHtml.length > 0) {
        const lineCount = detailHtml.split("\n").length;
        if (lineCount > 8) {
          const overhead = "\n\n<blockquote expandable></blockquote>".length;
          const budget = TELEGRAM_HARD_LIMIT - baseHtml.length - overhead - 16;
          fullHtml = `${baseHtml}\n\n<blockquote expandable>${truncateHtml(detailHtml, Math.max(40, budget))}</blockquote>`;
        } else {
          fullHtml = truncateHtml(`${baseHtml}\n\n${detailHtml}`, TELEGRAM_HARD_LIMIT);
        }
      }
      const replyMarkup =
        data.diff.trim().length > 0
          ? new InlineKeyboard().text(t.btnDownloadDiff, `task_diff_file:${task.id}`)
          : undefined;
      await this.enqueue(() =>
        this.apiSendMessage(chatId, fullHtml, replyMarkup !== undefined ? { replyMarkup } : undefined),
      );
      return;
    }

    if (action === "task_diff_file") {
      const data = await this.loadTaskDiffData(task);
      if (data.diff.trim().length === 0) {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastNoDiff }));
        return;
      }
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingDiff }));
      const caption = redactSecrets(`${task.title} (${task.id})`, this.secrets);
      await this.enqueue(() => this.deliverNamedDocument(chatId, `${task.id}.diff`, data.diff, caption));
      return;
    }

    if (action === "task_timeline") {
      const events = listTaskEvents(this.db, taskId).map((ev) => ({
        at: ev.createdAt,
        kind: ev.kind,
        detail: summarizeTimelinePayload(ev.payload, this.secrets),
      }));
      const messages = this.db
        .query<{ role: string; content: string; created_at: number }, [string]>(
          "SELECT role, content, created_at FROM messages WHERE task_id = ? ORDER BY id ASC",
        )
        .all(taskId)
        .map((msg) => ({
          at: msg.created_at,
          kind: `msg:${msg.role}`,
          detail: compactSummary(redactSecrets(msg.content, this.secrets), 140).text,
        }));
      const merged = [...events, ...messages].sort((a, b) => a.at - b.at);
      if (merged.length === 0) {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastNoTimeline }));
        await this.enqueue(() => this.apiSendMessage(chatId, escapeHtml(t.noEventsRecorded)));
        return;
      }
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingTimeline }));
      const recent = merged.slice(-20);
      const header = `<b>${escapeHtml(t.timelineHeader)}</b> · <code>${escapeHtml(task.id)}</code>`;
      const formattedLines = recent.map((entry) => {
        const stamp = new Date(entry.at * 1000).toISOString().slice(11, 19);
        const detail = entry.detail.length > 0 ? ` — ${escapeHtml(entry.detail)}` : "";
        return `<code>${stamp}</code> <b>${escapeHtml(entry.kind)}</b>${detail}`;
      });
      const body = formattedLines.join("\n");
      const html =
        formattedLines.length > 6
          ? `${header}\n\n<blockquote expandable>${truncateHtml(body, TELEGRAM_HARD_LIMIT - header.length - 48)}</blockquote>`
          : truncateHtml(`${header}\n\n${body}`, TELEGRAM_HARD_LIMIT);
      await this.enqueue(() => this.apiSendMessage(chatId, html));
    }
  }

  /** Handles `wave_report:<waveId>` inline button callbacks. */
  private async handleWaveReportCallback(ctx: Context, waveId: string): Promise<void> {
    const t = this.i18n;
    const chatId = ctx.callbackQuery?.message?.chat.id ?? this.resolveChatId();
    const wave = getWaveSummary(this.db, waveId);
    if (wave.total === 0) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastWaveNotFound }));
      return;
    }
    if (chatId === null) {
      await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastError }));
      return;
    }
    const nowSec = this.now();
    const metricsByTaskId: Record<string, ReturnType<typeof computeTaskMetrics>> = {};
    for (const task of wave.tasks) {
      metricsByTaskId[task.id] = computeTaskMetrics(task, listTaskEvents(this.db, task.id), nowSec);
    }
    const md = redactSecrets(formatWaveMarkdownReport(wave, wave.tasks, metricsByTaskId), this.secrets);
    const html = markdownToTelegramHtml(md);
    await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastSendingReport }));
    if (md.length > REPORT_DOCUMENT_THRESHOLD || html.length > REPORT_DOCUMENT_THRESHOLD) {
      await this.enqueue(() => this.deliverNamedDocument(chatId, `wave-${wave.waveId}-report.md`, md, `Wave ${wave.waveId}`));
    } else {
      await this.enqueue(() => this.apiSendMessage(chatId, html));
    }
  }

  private async handleCallbackContext(ctx: Context): Promise<void> {
    try {
      const query = ctx.callbackQuery;
      if (query === undefined || !this.isAllowed(query.from.id)) return; // silent drop for strangers
      const data = query.data ?? "";
      const t = this.i18n;

      if (data === "update_install") {
        await this.handleUpdateInstallCallback(ctx);
        return;
      }

      const taskMatch =
        /^(task_report|task_diff|task_diff_file|task_timeline|task_retry|task_inspect):(t_[A-Za-z0-9_]+)$/.exec(data);
      if (taskMatch !== null) {
        await this.handleTaskActionCallback(
          ctx,
          taskMatch[1] as
            | "task_report"
            | "task_diff"
            | "task_diff_file"
            | "task_timeline"
            | "task_retry"
            | "task_inspect",
          taskMatch[2]!,
        );
        return;
      }

      const waveMatch = /^wave_report:([A-Za-z0-9._-]+)$/.exec(data);
      if (waveMatch !== null) {
        await this.handleWaveReportCallback(ctx, waveMatch[1]!);
        return;
      }

      const match = /^(approve_once|approve_session|approve_always|approve|deny):([A-Za-z0-9_]+)$/.exec(data);
      if (match === null) {
        await ctx.answerCallbackQuery({ text: t.toastUnknownAction });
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
        // If `approval_resolved` already fired synchronously inside
        // `resolveApproval` and claimed the prompt edit, skip the duplicate.
        const stored = this.promptMessages.get(approvalId);
        const alreadyClaimed = stored !== undefined && stored.resolved;
        if (stored !== undefined) stored.resolved = true;
        const isTask = outcome.taskId !== null && outcome.taskId !== undefined;
        if (!alreadyClaimed) {
          const suffix = !allow
            ? `\n\n${t.resolvedDenied}`
            : scope === "session"
              ? `\n\n${isTask ? t.resolvedTask : t.resolvedSession}`
              : scope === "always"
                ? `\n\n${t.resolvedAlways}`
                : `\n\n${t.resolvedApproved}`;
          void this.enqueue(() => this.editPromptMessage(approvalId, suffix));
        }
        const answerText = !allow
          ? t.toastDenied
          : scope === "session"
            ? isTask
              ? t.toastTask
              : t.toastSession
            : scope === "always"
              ? t.toastAlways
              : t.toastApproved;
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: answerText }));
      } else if (outcome.reason === "already_resolved") {
        // Claim resolution synchronously before awaiting answerCallbackQuery so
        // concurrent "already resolved" clicks only annotate the prompt once.
        const stored = this.promptMessages.get(approvalId);
        const alreadyClaimed = stored !== undefined && stored.resolved;
        if (stored !== undefined) stored.resolved = true;
        if (!alreadyClaimed) {
          void this.enqueue(() =>
            this.editPromptMessage(approvalId, `\n\n${t.alreadyResolvedSuffix}`, {
              skipIfResolved: stored === undefined,
            }),
          );
        }
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastAlreadyResolved }));
      } else {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: t.toastUnknownApprovalId }));
      }
    } catch (err) {
      this.log(`telegram callback handler error: ${describeError(err)}`);
      try {
        await this.callWithRetry(() => ctx.answerCallbackQuery({ text: this.i18n.toastError }));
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
    this.pendingHubApprovals.clear();
    this.stopTypingHeartbeat();
  }

  // ------------------------------------------------------ typing heartbeat

  /** Best-effort single `sendChatAction(chatId, "typing")` call; never throws or delays message delivery. */
  private sendTypingAction(chatId: number): void {
    if (!this.running || this.typingIntervalMs <= 0) return;
    if (typeof this.bot.api?.sendChatAction !== "function") return;
    if (this.typingInFlight) return;
    this.typingInFlight = true;
    try {
      void Promise.resolve(this.bot.api.sendChatAction(chatId, "typing"))
        .catch(() => {
          // Best-effort & silent on network/rate-limit errors.
        })
        .finally(() => {
          this.typingInFlight = false;
        });
    } catch {
      this.typingInFlight = false;
    }
  }

  /** Starts (or restarts) the periodic typing heartbeat while a hub turn is active. */
  private startTypingHeartbeat(): void {
    this.stopTypingHeartbeat();
    if (!this.running || this.typingIntervalMs <= 0) return;
    if (this.activeTurn === null || this.activeTurn.ended) return;
    if (this.pendingHubApprovals.size > 0) return;
    if (typeof this.bot.api?.sendChatAction !== "function") return;
    const chatId = this.resolveChatId();
    if (chatId === null) return;

    this.sendTypingAction(chatId);
    const timer = setInterval(() => {
      if (
        !this.running ||
        this.activeTurn === null ||
        this.activeTurn.ended ||
        this.pendingHubApprovals.size > 0
      ) {
        this.stopTypingHeartbeat();
        return;
      }
      const currentChatId = this.resolveChatId();
      if (currentChatId === null) {
        this.stopTypingHeartbeat();
        return;
      }
      this.sendTypingAction(currentChatId);
    }, this.typingIntervalMs);
    timer.unref?.();
    this.typingTimer = timer;
  }

  /** Immediately clears the active typing interval timer (idempotent). */
  private stopTypingHeartbeat(): void {
    if (this.typingTimer !== null) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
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
              void this.enqueue(() => this.deliverChunkedText(text));
            } else {
              void this.enqueue(async () => {
                await this.deliverChunkedText(text);
                await this.deliverFiles(chatId, files);
              });
            }
          } else if (this.activeTurn !== null) {
            this.activeTurn.trailing.push({ text: event.message.content, files });
          } else {
            const card = this.formatOutboundNoticeCard(event.message.content);
            if (card === null) break;
            const chatId = this.resolveChatId();
            if (files.length === 0 || chatId === null) {
              void this.enqueue(() => this.deliverFormattedCard(card));
            } else {
              void this.enqueue(async () => {
                await this.deliverFormattedCard(card);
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
          this.startTypingHeartbeat();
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
        case "turn_text_reset": {
          const turn = this.activeTurn;
          if (turn === null || turn.turnId !== event.turnId || turn.ended) break;
          turn.text = event.text;
          turn.dirty = event.text.length > 0;
          if (turn.timer !== null) {
            clearTimeout(turn.timer);
            turn.timer = null;
          }
          if (turn.dirty) {
            this.scheduleFlush(turn);
          }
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
          this.stopTypingHeartbeat();
          this.pendingHubApprovals.clear();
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
          this.stopTypingHeartbeat();
          this.pendingHubApprovals.clear();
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
          if (event.approval.taskId === null) {
            this.pendingHubApprovals.add(event.approval.approvalId);
            this.stopTypingHeartbeat();
          }
          void this.sendApprovalPrompt(event.approval);
          if (event.approval.taskId !== null) {
            this.onTaskApprovalChange(event.approval.taskId, "waiting_approval");
          }
          break;
        }
        case "approval_resolved": {
          this.handleApprovalResolved(event);
          if (event.taskId === null) {
            const wasPending = this.pendingHubApprovals.delete(event.approvalId);
            if (
              wasPending &&
              this.pendingHubApprovals.size === 0 &&
              this.activeTurn !== null &&
              !this.activeTurn.ended
            ) {
              this.startTypingHeartbeat();
            }
          } else {
            this.onTaskApprovalChange(event.taskId, "in_progress");
          }
          break;
        }
        case "task_activity": {
          this.onTaskActivity(event.activity);
          break;
        }
        case "session_reset":
        case "stopped": {
          this.stopTypingHeartbeat();
          this.pendingHubApprovals.clear();
          break;
        }
        default:
          // session_reaped / usage: their user-facing text arrives as
          // assistant `message` events.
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

  private buildPreviewHtml(text: string): string | null {
    const previewRaw = redactSecrets(text, this.secrets);
    if (previewRaw.trim().length === 0) return null;
    const preview =
      previewRaw.length > PREVIEW_TAIL_CHARS ? `…\n${previewRaw.slice(-PREVIEW_TAIL_CHARS)}` : previewRaw;
    return truncateHtml(markdownToTelegramHtml(preview), TELEGRAM_HARD_LIMIT);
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
      const chatId = this.resolveChatId();
      if (chatId === null) return;
      if (this.buildPreviewHtml(turn.text) === null) return;
      await this.enqueueTurnApi(turn, async () => {
        // Recompute from the live turn buffer at execution time so a mid-turn
        // reset or newer delta that landed while waiting in the queue is never
        // overwritten by stale pre-reset text.
        const html = this.buildPreviewHtml(turn.text);
        if (html === null) return;
        if (turn.previewMessageId === null) {
          const sent = await this.apiSendMessage(chatId, html);
          if (sent === null) {
            turn.dirty = true;
          } else {
            turn.previewMessageId = sent;
            turn.lastSentText = html;
          }
        } else if (html !== turn.lastSentText) {
          const messageId = turn.previewMessageId;
          const edited = await this.apiEditMessageText(chatId, messageId, html);
          if (edited) turn.lastSentText = html;
          else turn.dirty = true;
        }
      });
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
    const stoppedLabel = this.i18n.stopped;
    const suffix = event.cancelled ? `\n\n${stoppedLabel}` : "";
    // Trailing entries equal to the final text are dropped: the orchestrator
    // emits the final text as an assistant message right before completion,
    // and turn_completed.files carries the same files. Other entries deliver
    // their files right after their text.
    for (const entry of turn.trailing) {
      if (entry.text === final) continue;
      const card = this.formatOutboundNoticeCard(entry.text);
      if (card === null) continue;
      await this.deliverFormattedCard(card);
      if (entry.files.length > 0) {
        const chatId = this.resolveChatId();
        if (chatId !== null) await this.deliverFiles(chatId, entry.files);
      }
    }
    const chatId = this.resolveChatId();
    if (turn.previewMessageId !== null && chatId !== null) {
      const plain = final.length > 0 ? redactSecrets(final, this.secrets) + suffix : suffix.length > 0 ? stoppedLabel : "";
      if (plain.length === 0) return;
      // longMessages "document" (spec §3.3) applies to previewed finals too:
      // the preview shrinks to the document caption and the full text goes out
      // as one .md document. When the edit fails the preview keeps its opening
      // and the final falls through to the chunked path below.
      if (this.longMessages === "document" && markdownToTelegramHtml(plain).length > LONG_MESSAGE_CHAR_LIMIT) {
        const captionHtml = truncateHtml(escapeHtml(truncate(plain, DOCUMENT_CAPTION_CHARS)), TELEGRAM_HARD_LIMIT);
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
      const chunks = renderMarkdownChunks(plain);
      const first = chunks[0] ?? "";
      if (first.length > 0 && first !== turn.lastSentText) {
        const edited = await this.apiEditMessageText(chatId, turn.previewMessageId, first);
        if (!edited) {
          // Editing the preview failed for a non-noop reason (e.g. uneditable/deleted
          // preview, 429 exhausted, network error, or persistent 400): deliver the
          // final text as a fresh message so an aborted partial draft is never left
          // as the user's final visible answer.
          await this.apiSendMessage(chatId, first);
        }
      }
      for (const extra of chunks.slice(1)) await this.apiSendMessage(chatId, extra);
      return;
    }
    const text = final.length > 0 ? redactSecrets(final, this.secrets) + suffix : suffix.length > 0 ? stoppedLabel : "";
    if (text.length > 0) await this.deliverChunkedText(text);
  }

  private async deliverTurnError(turn: ActiveTurn, message: string): Promise<void> {
    const kept = turn.trailing
      .map((entry) => this.formatOutboundNoticeCard(entry.text))
      .filter((entry): entry is FormattedTelegramCard => entry !== null);
    const text = kept.length > 0 ? kept.map((c) => (c.isHtml ? toPlainTextFallback(c.text) : c.text)).join("\n\n") : `⚠️ ${message}`;
    const chatId = this.resolveChatId();
    if (turn.previewMessageId !== null && chatId !== null) {
      const chunks = renderMarkdownChunks(redactSecrets(text, this.secrets));
      const first = chunks[0] ?? "";
      if (first.length > 0 && first !== turn.lastSentText) {
        const edited = await this.apiEditMessageText(chatId, turn.previewMessageId, first);
        if (!edited) {
          await this.apiSendMessage(chatId, first);
        }
      }
      for (const extra of chunks.slice(1)) await this.apiSendMessage(chatId, extra);
      return;
    }
    await this.deliverChunkedText(text);
  }
}
