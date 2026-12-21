// Terminal chat client (`agy-hub chat`): a readline REPL speaking the
// authenticated loopback WS/JSON protocol of src/channels/ws-server.ts.
//
// Pure helpers (parseChatInput, createChatRenderer) are exported separately
// so they can be unit-tested offline without any socket or console usage.

import * as readline from "node:readline";
import * as path from "node:path";
import type { HandleResult, HubEvent } from "../hub/orchestrator";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  type Attachment,
  checkDeliverableFile,
  describeAttachment,
  formatBytes,
} from "../media";

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

export type ChatInput =
  | { kind: "empty" }
  | { kind: "exit" }
  | { kind: "approval"; allow: boolean; id: string }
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

/** Classifies one REPL input line. */
export function parseChatInput(line: string): ChatInput {
  const text = line.trim();
  if (text.length === 0) return { kind: "empty" };
  if (EXIT_COMMANDS.has(text.toLowerCase())) return { kind: "exit" };

  const tokens = text.split(/\s+/);
  const head = (tokens[0] ?? "").toLowerCase();
  const isApprovalHead = APPROVAL_ALIASES.has(head) || DENY_ALIASES.has(head);
  if (isApprovalHead) {
    const id = tokens[1];
    if (id === undefined) return { kind: "approval_usage" };
    return { kind: "approval", allow: APPROVAL_ALIASES.has(head), id };
  }
  if (ATTACH_COMMANDS.has(head)) {
    // Client-side only (spec §3.5): the path stays on this machine and is
    // validated + staged by runCliChat, never sent to the hub as text.
    const filePath = tokens[1];
    if (filePath === undefined) return { kind: "attach_usage" };
    return { kind: "attach", path: filePath };
  }
  if (text.startsWith("/")) return { kind: "command", command: text };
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
  /** Set on turn_error: keep buffering trailing system messages briefly. */
  ending: boolean;
  errorMessage: string;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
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
            ending: false,
            errorMessage: "",
            finalizeTimer: null,
          };
          break;
        }
        case "turn_text_delta": {
          if (turn === null || event.turnId !== turn.turnId) break;
          write(event.text);
          turn.streamed += event.text;
          break;
        }
        case "turn_tool_call": {
          write(`🔧 ${event.toolCall.title ?? event.toolCall.name ?? event.toolCall.toolCallId}\n`);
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
          write(
            `🔐 APPROVAL REQUIRED  ${approval.approvalId}  (${scope})\n` +
              `   ${approval.title}\n` +
              `   ${approval.preview}\n` +
              `   → /approve ${approval.approvalId}   |   /deny ${approval.approvalId}\n`,
          );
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
  /** Default process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Default process.stdout. */
  output?: NodeJS.WritableStream;
  /** Reconnect attempts after an abnormal drop; default 20, 0 disables reconnecting. */
  maxReconnectAttempts?: number;
  /** Base delay for the exponential reconnect backoff; default 500 ms. */
  reconnectBaseDelayMs?: number;
}

/** Exit codes returned by runCliChat. */
export const CHAT_EXIT_OK = 0;
export const CHAT_EXIT_DISCONNECTED = 1;

/**
 * Runs the interactive terminal chat, reconnecting after abnormal drops.
 * Never throws. Resolves with 0 after a normal exit (`/exit`, Ctrl-C, input
 * closed) and with 1 when the daemon could not be reached on the first
 * connect or the reconnect budget was exhausted, so `agy-hub chat` reports
 * the failure through its process exit code.
 */
export async function runCliChat(opts: CliChatOptions): Promise<number> {
  const host = opts.host ?? "127.0.0.1";
  const output = opts.output ?? process.stdout;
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
  let wroteSincePrompt = false;
  const renderer = createChatRenderer((text) => {
    output.write(text);
    if (text.endsWith("\n")) wroteSincePrompt = true;
  });
  /** Re-print the prompt after async output only when nothing is buffered. */
  const maybePrompt = (): void => {
    if (rl !== null && rl.line.length === 0 && wroteSincePrompt) {
      rl.prompt(true);
      wroteSincePrompt = false;
    }
  };

  let resolveFinished: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  let finishedOnce = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const finish = (): void => {
    if (finishedOnce) return;
    finishedOnce = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      rl?.close();
    } catch {
      // Already closed.
    }
    rl = null;
    resolveFinished();
  };

  let handleLine: (line: string) => Promise<void> = async () => {};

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
    const created = readline.createInterface({
      input: input as NodeJS.ReadableStream,
      output: rlOutput as NodeJS.WritableStream,
      prompt: "> ",
    });
    rl = created;
    created.prompt();
    created.on("line", (line: string) => {
      void handleLine(line);
    });
    created.on("SIGINT", () => {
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
      const res = await fetch(`http://${host}:${opts.port}/api/messages?limit=20`, { headers: authHeaders });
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
      write(`Disconnected from agy-hub (code ${code})\n`);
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
    write(`Cannot connect to ws://${host}:${opts.port} — is \`agy-hub daemon\` running?\n`);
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
          const res = await fetch(`http://${host}:${opts.port}/api/approvals/${encodeURIComponent(parsed.id)}`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ allow: parsed.allow, source: "cli" }),
          });
          if (res.status === 401) {
            write("unauthorized: check daemon.token\n");
          } else {
            const body = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
            if (res.ok && body?.ok === true) {
              write(parsed.allow ? `✅ approved ${parsed.id}\n` : `❌ denied ${parsed.id}\n`);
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
