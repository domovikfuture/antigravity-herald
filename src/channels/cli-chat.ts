// Terminal chat client (`herald chat`): a readline REPL speaking the
// authenticated loopback WS/JSON protocol of src/channels/ws-server.ts.
//
// Pure helpers (parseChatInput, createChatRenderer) are exported separately
// so they can be unit-tested offline without any socket or console usage.

import * as readline from "node:readline";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { formatPermissionRuleLabel, type ApprovalScope } from "../acp/permissions";
import type { HandleResult, HubEvent } from "../hub/orchestrator";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  type Attachment,
  checkDeliverableFile,
  describeAttachment,
  formatBytes,
} from "../media";
import { extractPastedFilePaths } from "./tui-images";
import { runTuiChat } from "./tui";

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

export type ChatInput =
  | { kind: "empty" }
  | { kind: "exit" }
  | { kind: "approval"; allow: boolean; id: string; scope?: ApprovalScope }
  | { kind: "approval_usage" }
  | { kind: "attach"; path: string }
  | { kind: "attach_usage" }
  | { kind: "command"; command: string }
  | { kind: "message"; content: string };

const EXIT_COMMANDS = new Set(["/exit", "/quit", "/q"]);
const APPROVAL_ALIASES = new Set(["/approve", "/a"]);
const DENY_ALIASES = new Set(["/deny", "/d"]);
const ATTACH_COMMANDS = new Set(["/attach"]);

/**
 * Every slash token parseChatInput interprets on the CLIENT (exit, approve,
 * deny, attach). Everything else starting with "/" is forwarded verbatim to
 * the hub (see HubOrchestrator.CHAT_COMMANDS in src/hub/orchestrator.ts).
 * Exported so the README test derives the documented list from the
 * implementation.
 */
export const CHAT_SLASH_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...EXIT_COMMANDS,
  ...APPROVAL_ALIASES,
  ...DENY_ALIASES,
  ...ATTACH_COMMANDS,
]);

/** Terminal escape sequences for bracketed paste mode (xterm / iTerm2 / Terminal.app). */
export const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
export const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";

/**
 * Returns the length of the longest suffix of `text` that matches a proper
 * prefix of `marker` (0..marker.length - 1). Used to hold partial escape
 * sequences across stream chunk boundaries.
 */
export function trailingPrefixLength(text: string, marker: string): number {
  const maxLen = Math.min(text.length, marker.length - 1);
  for (let len = maxLen; len > 0; len -= 1) {
    if (marker.startsWith(text.slice(text.length - len))) return len;
  }
  return 0;
}

export interface BracketedPasteStream {
  stream: PassThrough;
  dispose(): void;
}

/**
 * Wraps a readable input stream so bracketed paste blocks
 * (`\x1b[200~ ... \x1b[201~`) are captured and delivered through `onPaste`
 * instead of being split on every newline by `readline`. Non-paste bytes pass
 * straight through to `stream`, preserving normal TTY editing and history.
 */
export function createBracketedPasteStream(
  source: NodeJS.ReadableStream,
  onPaste: (text: string) => void,
  options: { escapeFlushMs?: number } = {},
): BracketedPasteStream {
  const escapeFlushMs = options.escapeFlushMs ?? 25;
  const stream = new PassThrough();
  const decoder = new StringDecoder("utf8");

  // Proxy TTY metadata/controls so readline keeps full line-editing on a TTY.
  const srcAny = source as unknown as {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    ref?: () => unknown;
    unref?: () => unknown;
  };
  const dstAny = stream as unknown as {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    ref?: () => unknown;
    unref?: () => unknown;
  };
  if (srcAny.isTTY !== undefined) dstAny.isTTY = srcAny.isTTY;
  if (srcAny.isTTY) {
    Object.defineProperty(dstAny, "isRaw", {
      configurable: true,
      get: () => srcAny.isRaw,
    });
  }
  if (typeof srcAny.setRawMode === "function") {
    dstAny.setRawMode = (mode: boolean) => srcAny.setRawMode!(mode);
  }
  if (typeof srcAny.ref === "function") {
    dstAny.ref = () => srcAny.ref!();
  }
  if (typeof srcAny.unref === "function") {
    dstAny.unref = () => srcAny.unref!();
  }

  let inPaste = false;
  let pasteBuf = "";
  let tail = "";
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const scheduleEscapeFlush = (): void => {
    clearFlushTimer();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (disposed || inPaste || tail.length === 0) return;
      const pending = tail;
      tail = "";
      stream.write(pending);
    }, escapeFlushMs);
  };

  const feed = (chunk: string): void => {
    if (chunk.length === 0) return;
    let data = tail + chunk;
    tail = "";
    clearFlushTimer();

    while (data.length > 0) {
      if (!inPaste) {
        const startIdx = data.indexOf(PASTE_START);
        if (startIdx >= 0) {
          if (startIdx > 0) stream.write(data.slice(0, startIdx));
          inPaste = true;
          pasteBuf = "";
          data = data.slice(startIdx + PASTE_START.length);
          continue;
        }
        const hold = trailingPrefixLength(data, PASTE_START);
        if (hold > 0) {
          const safe = data.slice(0, data.length - hold);
          if (safe.length > 0) stream.write(safe);
          tail = data.slice(data.length - hold);
          scheduleEscapeFlush();
        } else {
          stream.write(data);
        }
        return;
      }

      const endIdx = data.indexOf(PASTE_END);
      if (endIdx >= 0) {
        pasteBuf += data.slice(0, endIdx);
        const normalized = pasteBuf.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        inPaste = false;
        pasteBuf = "";
        data = data.slice(endIdx + PASTE_END.length);
        onPaste(normalized);
        continue;
      }
      const hold = trailingPrefixLength(data, PASTE_END);
      if (hold > 0) {
        pasteBuf += data.slice(0, data.length - hold);
        tail = data.slice(data.length - hold);
      } else {
        pasteBuf += data;
      }
      return;
    }
  };

  const onData = (chunk: Buffer | string): void => {
    if (disposed) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    feed(text);
  };

  const onEnd = (): void => {
    if (disposed) return;
    clearFlushTimer();
    const rest = decoder.end();
    if (rest.length > 0) feed(rest);
    if (inPaste) {
      const normalized = (pasteBuf + tail).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      inPaste = false;
      pasteBuf = "";
      tail = "";
      if (normalized.length > 0) onPaste(normalized);
    } else if (tail.length > 0) {
      const pending = tail;
      tail = "";
      stream.write(pending);
    }
    dispose();
    stream.end();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearFlushTimer();
    source.off("data", onData);
    source.off("end", onEnd);
    source.off("close", onEnd);
  };

  source.on("data", onData);
  source.on("end", onEnd);
  source.on("close", onEnd);

  return { stream, dispose };
}

/**
 * Extracts and clears the active readline input buffer cleanly in Bun on both
 * TTY (`rl.line`/`rl.cursor`) and non-TTY (`_line_buffer`) interfaces.
 */
function takeCurrentReadlineLine(iface: readline.Interface): string {
  const anyRl = iface as unknown as {
    terminal?: boolean;
    line: string;
    cursor: number;
    _line_buffer?: string;
  };
  if (anyRl.terminal === true) {
    const current = anyRl.line ?? "";
    anyRl.line = "";
    anyRl.cursor = 0;
    return current;
  }
  const current = anyRl._line_buffer ?? "";
  anyRl._line_buffer = "";
  return current;
}

/** Classifies one REPL input line. */
export function parseChatInput(line: string): ChatInput {
  const text = line.trim();
  if (text.length === 0) return { kind: "empty" };
  if (text.includes("\n")) return { kind: "message", content: text };
  if (EXIT_COMMANDS.has(text.toLowerCase())) return { kind: "exit" };

  const tokens = text.split(/\s+/);
  const head = (tokens[0] ?? "").toLowerCase();
  const isApprovalHead = APPROVAL_ALIASES.has(head) || DENY_ALIASES.has(head);
  if (isApprovalHead) {
    const id = tokens[1];
    if (id === undefined) return { kind: "approval_usage" };
    const allow = APPROVAL_ALIASES.has(head);
    const flag = tokens[2]?.toLowerCase();
    if (allow && flag === "--session") {
      return { kind: "approval", allow: true, id, scope: "session" };
    }
    if (allow && flag === "--always") {
      return { kind: "approval", allow: true, id, scope: "always" };
    }
    return { kind: "approval", allow, id };
  }
  if (ATTACH_COMMANDS.has(head)) {
    // Client-side only (spec §3.5): the path stays on this machine and is
    // validated + staged by runCliChat, never sent to the hub as text.
    const filePath = tokens[1];
    if (filePath === undefined) return { kind: "attach_usage" };
    return { kind: "attach", path: filePath };
  }
  // Only single-segment slash tokens (e.g. `/status`, `/model`, `/new`) are
  // commands; filesystem paths like `/var/folders/.../pasted-image.png` are
  // plain messages (or pasted attachments handled by the client).
  if (/^\/[A-Za-z0-9_-]+$/.test(tokens[0] ?? "")) return { kind: "command", command: text };
  return { kind: "message", content: text };
}

// ---------------------------------------------------------------------------
// Event renderer
// ---------------------------------------------------------------------------

export interface ChatRenderer {
  handleEvent(event: HubEvent): void;
  handleResult(result: HandleResult): void;
  handleError(error: string): void;
}

interface RenderTurnState {
  turnId: number;
  streamed: string;
  trailing: string[];
  /** Set once an assistant `message` was rendered for this turn. */
  renderedAssistant: boolean;
  /** Tool call IDs already printed during this turn (dedups ACP tool_call_update spam). */
  seenToolCalls: Set<string>;
  /** True right after a tool-call line, so the next assistant text starts cleanly on a new line. */
  lastWasToolCall: boolean;
  /** Set on turn_error: keep buffering trailing system messages briefly. */
  ending: boolean;
  errorMessage: string;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
}

/** Maximum characters shown for one tool-call status line in `herald chat`. */
export const TOOL_CALL_SUMMARY_MAX_CHARS = 100;

/**
 * Formats a tool call as a single compact status line (newlines and repeated
 * whitespace collapsed, truncated with `…` past `maxChars`).
 */
/**
 * Simplifies noisy relative parent paths (e.g. `../../Shared/agy-hub/src/config.ts`)
 * and deep absolute paths inside tool call titles for clean TUI display.
 */
export function shortenToolPaths(text: string): string {
  // Collapse `../../foo/bar/src/file.ts` -> `src/file.ts` (last 2–3 meaningful segments)
  return text.replace(/(?:(?:\.\.\/)+)([^\s'"]+)/g, (_match, rest: string) => {
    const parts = rest.split("/").filter(Boolean);
    if (parts.length <= 2) return parts.join("/");
    return parts.slice(-2).join("/");
  });
}

export function formatToolCallSummary(
  toolCall: { toolCallId: string; title?: string | null; name?: string | null },
  maxChars = TOOL_CALL_SUMMARY_MAX_CHARS,
): string {
  const raw = toolCall.title ?? toolCall.name ?? toolCall.toolCallId;
  const oneLine = shortenToolPaths(raw.replace(/\s+/g, " ").trim());
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Grace period after turn_error for the trailing system message frame(s). */
export const TRAILING_GRACE_MS = 40;

/** Reconnect backoff: `baseMs * 2^attempt`, capped at `capMs`. */
export function nextReconnectDelayMs(attempt: number, baseMs = 500, capMs = 10_000): number {
  const delay = baseMs * 2 ** Math.max(0, attempt);
  return Math.min(delay, capMs);
}

/**
 * Builds a message-id deduper: the returned predicate returns true iff the id
 * has not been seen before (and records it), so duplicated `message` events
 * (replay vs. live overlap) are rendered exactly once.
 */
export function createMessageDeduper(): (id: number) => boolean {
  const seen = new Set<number>();
  return (id: number) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
}

/**
 * Builds a pure renderer: every line goes through `write`, no console usage.
 * Streaming deltas are printed immediately; trailing assistant/system
 * messages that arrive mid-turn are buffered and flushed on completion,
 * deduplicated against the final turn text (mirroring the Telegram channel).
 * After `turn_error` the orchestrator posts the failure as a `message` right
 * away; over a socket that is a separate frame, so the turn stays in an
 * `ending` state for a short grace period (or until the next non-message
 * event) to capture it without printing the error twice.
 */
export function createChatRenderer(write: (text: string) => void): ChatRenderer {
  let turn: RenderTurnState | null = null;

  const finalizeErroredTurn = (captured: RenderTurnState): void => {
    if (captured.finalizeTimer !== null) {
      clearTimeout(captured.finalizeTimer);
      captured.finalizeTimer = null;
    }
    if (turn === captured) turn = null;
    const text = captured.trailing.length > 0
      ? captured.trailing.join("\n\n")
      : `⚠️ ${captured.errorMessage}`;
    write(`${text}\n`);
  };

  return {
    handleEvent(event: HubEvent): void {
      // Any non-message event after turn_error ends the grace period first.
      if (turn !== null && turn.ending && event.type !== "message" && event.type !== "turn_error") {
        finalizeErroredTurn(turn);
      }
      switch (event.type) {
        case "message": {
          const message = event.message;
          if (message.role === "user") {
            // cli-originated user messages are suppressed server-side.
            write(`[${message.source}] ${message.content}\n`);
            // Files handed in with a user message (spec §3.5); assistant
            // content already carries its 📎 lines — never duplicated here.
            for (const file of event.files ?? []) write(`📎 ${file}\n`);
          } else if (turn !== null) {
            turn.trailing.push(message.content);
            turn.renderedAssistant = true;
          } else {
            write(`${message.content}\n`);
          }
          break;
        }
        case "turn_started": {
          turn = {
            turnId: event.turnId,
            streamed: "",
            trailing: [],
            renderedAssistant: false,
            seenToolCalls: new Set(),
            lastWasToolCall: false,
            ending: false,
            errorMessage: "",
            finalizeTimer: null,
          };
          break;
        }
        case "turn_text_reset": {
          if (turn === null || event.turnId !== turn.turnId) break;
          if (turn.streamed.length > 0 && !turn.streamed.endsWith("\n")) write("\n");
          turn.streamed = event.text;
          if (event.text.length > 0) write(event.text);
          turn.lastWasToolCall = false;
          break;
        }
        case "turn_text_delta": {
          if (turn === null || event.turnId !== turn.turnId) break;
          if (turn.lastWasToolCall) {
            if (!event.text.startsWith("\n")) write("\n");
            turn.lastWasToolCall = false;
          }
          write(event.text);
          turn.streamed += event.text;
          break;
        }
        case "turn_tool_call": {
          const id = event.toolCall.toolCallId;
          if (turn !== null && event.turnId === turn.turnId) {
            if (id.length > 0 && turn.seenToolCalls.has(id)) break;
            if (id.length > 0) turn.seenToolCalls.add(id);
            if (turn.streamed.length > 0 && !turn.streamed.endsWith("\n") && !turn.lastWasToolCall) {
              write("\n");
            }
            turn.lastWasToolCall = true;
          }
          write(`🔧 ${formatToolCallSummary(event.toolCall)}\n`);
          break;
        }
        case "turn_completed": {
          const captured = turn;
          turn = null;
          if (captured === null || event.turnId !== captured.turnId) break;
          const final = event.text.length > 0 ? event.text : captured.streamed;
          for (const entry of captured.trailing) {
            if (entry === final) continue;
            write(`\n${entry}`);
          }
          if (final !== captured.streamed) write(`\n${final}`);
          // Files without an assistant message carrying the 📎 lines (spec
          // §3.5); never happens today, kept as a fallback.
          if (!captured.renderedAssistant) {
            for (const file of event.files ?? []) write(`📎 ${file}\n`);
          }
          write("\n");
          break;
        }
        case "turn_error": {
          const captured = turn;
          if (captured === null || event.turnId !== captured.turnId || captured.ending) break;
          captured.ending = true;
          captured.errorMessage = event.message;
          captured.finalizeTimer = setTimeout(() => {
            captured.finalizeTimer = null;
            if (turn === captured) finalizeErroredTurn(captured);
          }, TRAILING_GRACE_MS);
          break;
        }
        case "approval_needed": {
          const approval = event.approval;
          const scope = approval.taskId === null ? "hub turn" : `task ${approval.taskId}`;
          const lines = [`🔐 APPROVAL REQUIRED  ${approval.approvalId}  (${scope})`];
          const supReason =
            typeof approval.supervisorReason === "string" && approval.supervisorReason.trim().length > 0
              ? approval.supervisorReason.trim()
              : "";
          if (supReason.length > 0) {
            lines.push(`   Supervisor: ${supReason}`);
          }
          lines.push(`   ${approval.title}`);
          if (approval.reason) {
            const prefix = `Escalated by hub (${supReason})`;
            const cleanedReason =
              supReason.length > 0 && approval.reason.trim() === prefix
                ? ""
                : supReason.length > 0 && approval.reason.trim().startsWith(`${prefix} · `)
                  ? approval.reason.trim().slice(prefix.length + 3).trim()
                  : approval.reason;
            if (cleanedReason.length > 0) lines.push(`   Reason: ${cleanedReason}`);
          }
          lines.push(`   ${approval.preview}`);
          if (approval.suggestedRule) {
            lines.push(`   Rule: ${formatPermissionRuleLabel(approval.suggestedRule)}`);
            const sessionFlag = approval.taskId !== null ? "--session (for this task)" : "--session";
            const alwaysPart =
              approval.suggestedRule.sessionOnly === true
                ? ""
                : `  |  /approve ${approval.approvalId} --always`;
            lines.push(
              `   → /approve ${approval.approvalId}  |  /approve ${approval.approvalId} ${sessionFlag}${alwaysPart}  |  /deny ${approval.approvalId}`,
            );
          } else {
            lines.push(`   → /approve ${approval.approvalId}   |   /deny ${approval.approvalId}`);
          }
          write(`${lines.join("\n")}\n`);
          break;
        }
        case "stopped": {
          write(`⏹ stopped (dropped ${event.droppedQueued} queued)\n`);
          break;
        }
        case "session_reset": {
          write("↺ hub session reset\n");
          break;
        }
        case "session_reaped": {
          write("(hub ACP session reaped after idle)\n");
          break;
        }
        case "usage":
          // The usage text arrives as a system `message` event.
          break;
      }
    },
    handleResult(result: HandleResult): void {
      if (!result.ok && result.reason === "idle") {
        write("nothing to stop.\n");
        return;
      }
      if (!result.ok && (result.reason === "unknown_command" || result.reason === "empty")) {
        // The system message arrives as an event.
        return;
      }
      if (result.ok && typeof result.queued === "number" && result.queued > 1) {
        write(`(queued: ${result.queued - 1} message(s) ahead)\n`);
      }
    },
    handleError(error: string): void {
      write(`⚠ ${error}\n`);
    },
  };
}

// ---------------------------------------------------------------------------
// REPL client
// ---------------------------------------------------------------------------

export interface CliChatOptions {
  port: number;
  token: string;
  /** Loopback only in practice; default "127.0.0.1". */
  host?: string;
  /** Profile label shown in the TUI header; refreshed from `/api/status`. */
  profile?: string;
  /** Forces the plain line-based REPL even on interactive TTY streams (`--plain`). */
  plain?: boolean;
  /** Default process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Default process.stdout. */
  output?: NodeJS.WritableStream;
  /** Reconnect attempts after an abnormal drop; default 20, 0 disables reconnecting. */
  maxReconnectAttempts?: number;
  /** Base delay for the exponential reconnect backoff; default 500 ms. */
  reconnectBaseDelayMs?: number;
  /** Injectable URL opener for the TUI `/ui` command. */
  openUrl?: (url: string) => Promise<boolean>;
  /** Injectable clipboard writer for the TUI `/copy` command. */
  copyText?: (text: string) => Promise<boolean>;
  /** Injectable clipboard image extractor for TUI `Ctrl+V` (default: macOS osascript -> inbox PNG). */
  pasteClipboardImage?: () => Promise<string | null>;
  /** Configured `voice.recordCommand` override for TUI `Ctrl+R` / `/voice`. */
  voiceRecordCommand?: string[];
  /** Injectable voice recorder for TUI `Ctrl+R` / `/voice` (v0.9.1). */
  recordVoice?: (opts: {
    signal: AbortSignal;
    onTick?: (elapsedSec: number) => void;
  }) => Promise<
    | { ok: true; audioBytes: Uint8Array; mimeType: string; fileName: string }
    | { ok: false; error: string }
  >;
  /**
   * Grace window (ms) after an approval card first renders during which bare
   * approval shortcuts (`Enter`, `y`, `1`, `n`, `2`, `Esc`, etc.) are ignored
   * to prevent accidental instant approvals; default 400 ms.
   */
  approvalGraceMs?: number;
}

/** Exit codes returned by runCliChat. */
export const CHAT_EXIT_OK = 0;
export const CHAT_EXIT_DISCONNECTED = 1;

/**
 * Runs the interactive terminal chat, reconnecting after abnormal drops.
 * Never throws. Resolves with 0 after a normal exit (`/exit`, Ctrl-C, input
 * closed) and with 1 when the daemon could not be reached on the first
 * connect or the reconnect budget was exhausted, so `herald chat` reports
 * the failure through its process exit code.
 */
export async function runCliChat(opts: CliChatOptions): Promise<number> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  if (!opts.plain && Boolean((input as NodeJS.ReadStream).isTTY) && Boolean((output as NodeJS.WriteStream).isTTY)) {
    return runTuiChat(opts);
  }
  const host = opts.host ?? "127.0.0.1";
  const isTtyOutput = Boolean((output as NodeJS.WriteStream).isTTY);
  const authHeaders = { authorization: `Bearer ${opts.token}` };
  const baseDelayMs = opts.reconnectBaseDelayMs ?? 500;
  const maxReconnectAttempts = opts.maxReconnectAttempts ?? 20;
  /** Process exit code: non-zero once the client gave up reaching the daemon. */
  let exitCode = CHAT_EXIT_OK;
  const write = (text: string): void => {
    output.write(text);
  };
  write(`Connecting to ws://${host}:${opts.port} …\n`);

  let rl: readline.Interface | null = null;
  let pasteFilter: BracketedPasteStream | null = null;
  let pasteModeEnabled = false;
  let pendingDraft: string | null = null;
  let promptVisible = false;
  let wroteSincePrompt = false;
  const renderer = createChatRenderer((text) => {
    if (isTtyOutput && promptVisible) {
      output.write("\r\x1b[2K");
      promptVisible = false;
    }
    output.write(text);
    if (text.endsWith("\n")) wroteSincePrompt = true;
  });
  /** Re-print the prompt after async output cleanly without mangling typed text. */
  const maybePrompt = (): void => {
    if (rl === null || !wroteSincePrompt) return;
    if (!isTtyOutput && rl.line.length > 0) return;
    rl.prompt(true);
    promptVisible = true;
    wroteSincePrompt = false;
  };

  let resolveFinished: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  let finishedOnce = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const shutdownAbort = new AbortController();
  const finish = (): void => {
    if (finishedOnce) return;
    finishedOnce = true;
    shutdownAbort.abort();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pasteModeEnabled) {
      pasteModeEnabled = false;
      output.write(BRACKETED_PASTE_DISABLE);
    }
    pasteFilter?.dispose();
    pasteFilter = null;
    try {
      rl?.close();
    } catch {
      // Already closed.
    }
    rl = null;
    const readable = input as { pause?: () => unknown; unref?: () => unknown };
    try {
      readable.pause?.();
      readable.unref?.();
    } catch {
      // Stream may already be destroyed.
    }
    resolveFinished();
  };

  let handleLine: (line: string) => Promise<void> = async () => {};

  const handlePaste = (rawText: string): void => {
    const stripped = rawText.replace(/\n+$/, "");
    if (stripped.length === 0) return;
    if (!stripped.includes("\n")) {
      // Single-line paste (even with a trailing newline): insert inline without submitting.
      pasteFilter?.stream.write(stripped);
      return;
    }
    const prefix = rl !== null ? takeCurrentReadlineLine(rl) : "";
    const chunk = prefix.length > 0 ? `${prefix}${stripped}` : stripped;
    pendingDraft = pendingDraft === null ? chunk : `${pendingDraft}\n${chunk}`;
    const lineCount = stripped.split("\n").length;
    if (isTtyOutput && prefix.length > 0) {
      write("\n");
      promptVisible = false;
    } else if (isTtyOutput && promptVisible) {
      output.write("\r\x1b[2K");
      promptVisible = false;
    }
    write(`[pasted ${lineCount} lines — press Enter to send, Ctrl+C to clear]\n`);
    if (rl !== null) {
      rl.setPrompt("... ");
      rl.prompt();
      promptVisible = true;
      wroteSincePrompt = false;
    }
  };

  /** Files staged with /attach, sent with the next message and then cleared. */
  const pendingAttachments: Attachment[] = [];

  // ------------------------------------------------------------- reconnect

  let ws: WebSocket | null = null;
  /** Highest message id seen, used as the `?after` watermark on reconnect. */
  let lastMessageId = 0;
  const isFreshMessageId = createMessageDeduper();
  let connectCount = 0;
  let reconnectAttempt = 0;
  /** Set when /exit, SIGINT or an input close closes the socket on purpose. */
  let intentionalClose = false;
  let historyFetched = false;

  /** The readline interface is created once, after the first open, and kept. */
  const createReadlineOnce = (): void => {
    if (rl !== null) return;
    const input = opts.input ?? process.stdin;
    const rlOutput = opts.output ?? process.stdout;
    pasteFilter = createBracketedPasteStream(input as NodeJS.ReadableStream, handlePaste);
    if (isTtyOutput) {
      output.write(BRACKETED_PASTE_ENABLE);
      pasteModeEnabled = true;
    }
    const created = readline.createInterface({
      input: pasteFilter.stream as NodeJS.ReadableStream,
      output: rlOutput as NodeJS.WritableStream,
      prompt: "> ",
    });
    rl = created;
    created.prompt();
    promptVisible = true;
    created.on("line", (line: string) => {
      void handleLine(line);
    });
    created.on("SIGINT", () => {
      if (pendingDraft !== null) {
        pendingDraft = null;
        takeCurrentReadlineLine(created);
        created.setPrompt("> ");
        write("\n(draft cleared)\n");
        created.prompt();
        promptVisible = true;
        wroteSincePrompt = false;
        return;
      }
      intentionalClose = true;
      ws?.close(1000, "interrupted");
    });
    created.on("close", () => {
      intentionalClose = true;
      ws?.close(1000, "input closed");
    });
  };

  /** Best-effort recent history; runs only on the FIRST connect. */
  const fetchRecentHistory = async (): Promise<void> => {
    if (historyFetched) return;
    historyFetched = true;
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/messages?limit=20`, {
        headers: authHeaders,
        signal: shutdownAbort.signal,
      });
      if (res.ok) {
        const body = (await res.json()) as {
          messages?: { id?: number; role: string; source: string; content: string }[];
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        // The history already shown must not be replayed again after a reconnect.
        for (const message of messages) {
          if (typeof message.id === "number" && message.id > lastMessageId) lastMessageId = message.id;
        }
        if (messages.length > 0) {
          write("--- recent history ---\n");
          for (const message of messages) {
            write(message.role === "user" ? `[${message.source}] ${message.content}\n` : `${message.content}\n`);
          }
          write("--- end history ---\n");
          wroteSincePrompt = true;
        }
      }
    } catch {
      // History is best-effort; ignore failures.
    }
  };

  /** After maxReconnectAttempts (0 = never reconnect), give up for good. */
  const scheduleReconnect = (code: number): void => {
    if (finishedOnce) return;
    if (reconnectAttempt >= maxReconnectAttempts) {
      write(`Disconnected from herald (code ${code})\n`);
      exitCode = CHAT_EXIT_DISCONNECTED;
      finish();
      return;
    }
    const delay = nextReconnectDelayMs(reconnectAttempt, baseDelayMs);
    reconnectAttempt += 1;
    write(`(reconnecting in ${delay} ms…)\n`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (finishedOnce) return;
      openSocket(lastMessageId);
    }, delay);
  };

  const failFirstConnect = (): void => {
    if (finishedOnce) return;
    write(`Cannot connect to ws://${host}:${opts.port} — is \`herald daemon\` running?\n`);
    exitCode = CHAT_EXIT_DISCONNECTED;
    finish();
  };

  const openSocket = (after: number | null): void => {
    connectCount += 1;
    const isFirstConnect = connectCount === 1;
    // First connect behaves exactly as before (no replay); reconnects carry
    // the last seen message id so the server replays everything in between.
    const path = after === null ? "/ws" : `/ws?after=${after}`;
    const sock = new WebSocket(`ws://${host}:${opts.port}${path}`, { headers: authHeaders });
    ws = sock;
    let errored = false;
    let opened = false;

    sock.onopen = () => {
      opened = true;
      reconnectAttempt = 0; // a healthy connection resets the backoff window
      void (async () => {
        if (isFirstConnect) await fetchRecentHistory();
        createReadlineOnce();
        maybePrompt();
      })();
    };

    sock.onmessage = (ev: MessageEvent) => {
      let frame: { type?: unknown; event?: unknown; result?: unknown; error?: unknown };
      try {
        frame = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as typeof frame;
      } catch {
        return;
      }
      if (frame.type === "event") {
        const event = frame.event as HubEvent;
        if (event !== null && typeof event === "object" && event.type === "message") {
          const id = (event.message as { id?: unknown }).id;
          if (typeof id === "number") {
            if (id > lastMessageId) lastMessageId = id;
            if (!isFreshMessageId(id)) return; // duplicate; never render twice
          }
        }
        renderer.handleEvent(event);
        maybePrompt();
      } else if (frame.type === "result") {
        renderer.handleResult(frame.result as HandleResult);
        maybePrompt();
      } else if (frame.type === "error") {
        renderer.handleError(typeof frame.error === "string" ? frame.error : String(frame.error));
        maybePrompt();
      }
    };

    sock.onerror = () => {
      errored = true;
      if (isFirstConnect && !opened) {
        failFirstConnect();
        return;
      }
      scheduleReconnect(1006);
    };

    sock.onclose = (ev: CloseEvent) => {
      if (intentionalClose) {
        finish();
        return;
      }
      if (errored) return; // already handled in onerror (incl. first-connect failure)
      if (isFirstConnect && !opened) {
        // Never got to open and no error event fired: keep today's
        // first-connect failure behaviour.
        failFirstConnect();
        return;
      }
      scheduleReconnect(ev.code);
    };
  };

  openSocket(null);

  handleLine = async (line: string): Promise<void> => {
    if (rl !== null) promptVisible = false;
    // Manual multi-line continuation via a single trailing backslash.
    if (line.endsWith("\\") && !line.endsWith("\\\\")) {
      const piece = line.slice(0, -1);
      pendingDraft = pendingDraft === null ? piece : `${pendingDraft}\n${piece}`;
      if (rl !== null) {
        rl.setPrompt("... ");
        rl.prompt();
        promptVisible = true;
        wroteSincePrompt = false;
      }
      return;
    }
    if (pendingDraft !== null) {
      const combined = line.length > 0 ? `${pendingDraft}\n${line}` : pendingDraft;
      pendingDraft = null;
      if (rl !== null) rl.setPrompt("> ");
      const trimmed = combined.trim();
      if (trimmed.length > 0) {
        sendStagedMessage(trimmed);
      } else {
        maybePrompt();
      }
      return;
    }
    const parsed = parseChatInput(line);
    switch (parsed.kind) {
      case "empty": {
        // An empty line with staged attachments still sends them (spec §3.5).
        if (pendingAttachments.length > 0) {
          sendStagedMessage("");
          return;
        }
        maybePrompt();
        return;
      }
      case "exit": {
        intentionalClose = true;
        ws?.close(1000, "bye");
        return;
      }
      case "approval_usage": {
        write("usage: /approve <id> | /deny <id>\n");
        maybePrompt();
        return;
      }
      case "attach_usage": {
        write("usage: /attach <path>\n");
        maybePrompt();
        return;
      }
      case "attach": {
        // Client-side command (spec §3.5): validate and stage locally.
        const filePath = path.resolve(parsed.path);
        const check = checkDeliverableFile(filePath, DEFAULT_MAX_ATTACHMENT_BYTES);
        const attachment = check.ok ? describeAttachment(filePath) : null;
        if (attachment === null) {
          write(`⚠️ ${check.ok ? "not a regular file" : check.reason}: ${filePath}\n`);
          maybePrompt();
          return;
        }
        pendingAttachments.push(attachment);
        write(
          `📎 staged: ${filePath} (${attachment.mimeType}, ${formatBytes(attachment.bytes)}) — it will be sent with your next message\n`,
        );
        maybePrompt();
        return;
      }
      case "approval": {
        try {
          const payload: { allow: boolean; source: string; scope?: ApprovalScope } = {
            allow: parsed.allow,
            source: "cli",
          };
          if (parsed.scope !== undefined) payload.scope = parsed.scope;
          const res = await fetch(`http://${host}:${opts.port}/api/approvals/${encodeURIComponent(parsed.id)}`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          if (res.status === 401) {
            write("unauthorized: check daemon.token\n");
          } else {
            const body = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
            if (res.ok && body?.ok === true) {
              const scopeTag =
                parsed.allow && parsed.scope && parsed.scope !== "once" ? ` (${parsed.scope})` : "";
              write(parsed.allow ? `✅ approved ${parsed.id}${scopeTag}\n` : `❌ denied ${parsed.id}\n`);
            } else if (body?.reason === "already_resolved") {
              write("already resolved\n");
            } else {
              write("unknown approval id\n");
            }
          }
        } catch {
          write("⚠ approval request failed\n");
        }
        maybePrompt();
        return;
      }
      case "command": {
        sendFrame({ type: "command", command: parsed.command });
        return;
      }
      case "message": {
        const pastedPaths = extractPastedFilePaths(parsed.content, DEFAULT_MAX_ATTACHMENT_BYTES);
        if (pastedPaths.length > 0) {
          for (const filePath of pastedPaths) {
            if (pendingAttachments.some((a) => a.path === filePath)) continue;
            const attachment = describeAttachment(filePath);
            if (attachment !== null) pendingAttachments.push(attachment);
          }
          sendStagedMessage("");
          return;
        }
        sendStagedMessage(parsed.content);
        return;
      }
    }
  };

  /** Sends the message with any staged attachments and clears the stage. */
  function sendStagedMessage(content: string): void {
    const attachments = pendingAttachments.splice(0);
    sendFrame({
      type: "message",
      content,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  /** Sends a client frame; silently dropped while the socket is not open. */
  function sendFrame(frame: unknown): void {
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      write("(not connected)\n");
      return;
    }
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      write("(send failed: connection closed)\n");
    }
  }

  await finished;
  return exitCode;
}
