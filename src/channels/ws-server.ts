// Authenticated loopback WS/HTTP server (spec section 5.2/5.5): the terminal
// CLI client's only entry point into the unified chat. Binds strictly to a
// loopback address, authenticates every /api/* route and the /ws upgrade with
// a constant-time bearer token comparison against daemon.token.

import { createHash, timingSafeEqual } from "node:crypto";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket } from "bun";
import { listMessagesSince, type StoredMessage } from "../kanban/state";
import { checkDeliverableFile, type Attachment } from "../media";
import type { HubEvent, HubOrchestrator } from "../hub/orchestrator";
import type { CronReloadOutcome } from "../cron/manager";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One shape for the reload result on both sides of `POST /api/cron/reload` (chat-ops spec §5.2). */
export type CronReloadResult = CronReloadOutcome;

export interface WsServerOptions {
  /** 0 picks an ephemeral port. */
  port: number;
  /** The daemon token from `~/.agy-hub/daemon.token`. */
  token: string;
  orchestrator: HubOrchestrator;
  db: Database;
  /**
   * Hot reload of cron jobs (chat-ops spec §5.2): re-reads `config.json` and
   * applies `cronJobs` to the live scheduler. Called by `POST /api/cron/reload`
   * after `agy-hub cron add|remove|pause|resume`. Absent → that route answers 501.
   */
  reloadCron?: () => CronReloadResult;
  /** Loopback address only; default "127.0.0.1". */
  host?: string;
  /** Maximum accepted JSON body size in bytes; default 65536. */
  maxBodyBytes?: number;
  /**
   * Called synchronously when an orchestrator handler throws for an incoming
   * frame (must NOT be async: a rejected promise from an async listener would
   * be unhandled). A throwing listener is caught and never breaks the reply;
   * the client still receives `{type:"error", error:"internal"}`. This is the
   * operator's signal in the daemon log.
   */
  onError?: (err: unknown) => void;
}

export interface WsServerHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

interface WsClientData {
  unsubscribe: (() => void) | null;
  /** `after` id from the upgrade query; null when the client asked for no replay. */
  after: number | null;
  /** While a replay is being flushed, live events buffer here instead of the socket. */
  merger: ReplayMerger | null;
}

/** Upper bound for one replay window (`?after=<id>`); clients page via reconnects. */
const REPLAY_DEFAULT_LIMIT = 500;

// ---------------------------------------------------------------------------
// Replay merger (pure): merges persisted history with concurrently buffered
// live events so a reconnecting client sees each message exactly once.
// ---------------------------------------------------------------------------

export interface ReplayMerger {
  /** Live events captured while the replay snapshot is being prepared. */
  buffer: HubEvent[];
  /**
   * Merges a persisted replay window with the buffered live events. Returns
   * the replayed messages (ascending, as given) and the buffered live events
   * minus `message` events whose id is <= the highest replayed id (or <=
   * `after` when nothing was replayed) — those already appear in the replay.
   */
  finish(replayed: StoredMessage[]): { replayed: StoredMessage[]; live: HubEvent[] };
}

/** Creates a merger for a client that asked to replay everything after `after`. */
export function createReplayMerger(after: number): ReplayMerger {
  const buffer: HubEvent[] = [];
  return {
    buffer,
    finish(replayed) {
      const lastId = replayed.length > 0 ? replayed[replayed.length - 1]!.id : after;
      const live = buffer.splice(0).filter((event) => {
        if (event.type !== "message") return true;
        return event.message.id > lastId;
      });
      return { replayed: [...replayed], live };
    },
  };
}

type BodyResult = { ok: true; body: unknown } | { ok: false; status: number; error: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Only loopback binds are allowed; anything else is refused at startup. */
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

/** Constant-time string comparison: hash both sides, compare fixed-size digests. */
function constantTimeEquals(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(.+)$/.exec(header.trim());
  return match === null ? null : match[1]!.trim();
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readJsonBody(req: Request, maxBodyBytes: number): Promise<BodyResult> {
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBodyBytes) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    return { ok: true, body: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

/** Numeric value of a pure integer literal ("42"); null for "", "abc", "-1", "1.5", "12abc". */
function integerLiteral(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) ? value : null;
}

/** Accepts only positive integer literals ("1", "42"); rejects "", "abc", "0", "-1", "1.5", "12abc". */
function parsePositiveInt(raw: string): number | null {
  const value = integerLiteral(raw);
  return value !== null && value > 0 ? value : null;
}

/** Accepts only non-negative integer literals ("0", "42"); rejects "", "abc", "-1", "1.5". */
function parseNonNegativeInt(raw: string): number | null {
  return integerLiteral(raw);
}

/**
 * Validates an `attachments` list from a client frame or POST body
 * (spec §3.5): an array of `{ path, kind, mimeType, bytes, name }` objects
 * with an absolute, existing regular file at `path`. Returns the parsed
 * Attachment objects, or null when any entry is invalid (frame rejected with
 * `invalid_attachments` / HTTP 400). Files are the channel's responsibility:
 * the client must have saved them already.
 */
export function parseAttachments(value: unknown): Attachment[] | null {
  if (!Array.isArray(value)) return null;
  const out: Attachment[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.path !== "string" || !path.isAbsolute(record.path)) return null;
    if (record.kind !== "image" && record.kind !== "document") return null;
    if (typeof record.mimeType !== "string" || record.mimeType.length === 0) return null;
    if (typeof record.bytes !== "number" || !Number.isInteger(record.bytes) || record.bytes < 0) return null;
    if (typeof record.name !== "string" || record.name.length === 0) return null;
    if (!checkDeliverableFile(record.path).ok) return null;
    out.push({
      path: record.path,
      kind: record.kind,
      mimeType: record.mimeType,
      bytes: record.bytes,
      name: record.name,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// startWsServer
// ---------------------------------------------------------------------------

export async function startWsServer(opts: WsServerOptions): Promise<WsServerHandle> {
  const host = opts.host ?? "127.0.0.1";
  if (!isLoopbackHost(host)) {
    throw new Error(`startWsServer refuses to bind non-loopback host: ${host}`);
  }
  const maxBodyBytes = opts.maxBodyBytes ?? 65_536;
  const { orchestrator, db, token } = opts;

  const isAuthorized = (req: Request): boolean => {
    const provided = bearerToken(req);
    return provided !== null && constantTimeEquals(provided, token);
  };

  const unauthorized = (): Response => json(401, { error: "unauthorized" });
  const methodNotAllowed = (): Response => json(405, { error: "method_not_allowed" });
  const notFound = (): Response => json(404, { error: "not_found" });

  const postMessage = async (req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { content?: unknown; source?: unknown; attachments?: unknown };
    if (typeof body.content !== "string") return json(400, { error: "invalid_body" });
    if (body.source !== undefined && body.source !== "cli") {
      return json(400, { error: "invalid_source" });
    }
    let attachments: Attachment[] = [];
    if (body.attachments !== undefined) {
      const parsedAttachments = parseAttachments(body.attachments);
      if (parsedAttachments === null) return json(400, { error: "invalid_attachments" });
      attachments = parsedAttachments;
    }
    const result = await orchestrator.handleUserMessage("cli", body.content, attachments);
    return json(result.ok ? 202 : 400, result);
  };

  // Notice (chat-ops spec §4.2): a redacted system message with NO model turn;
  // never media-enabled (a caller must not push files by printing a path).
  const postNotice = async (req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { text?: unknown } | null;
    // A literal JSON `null` body must be a 400 too, not a 500 from the deref.
    if (body === null || typeof body.text !== "string" || body.text.trim().length === 0) return json(400, { error: "invalid_body" });
    const message = orchestrator.postSystemMessage(body.text, { media: false });
    return json(200, { ok: true, messageId: message.id });
  };

  const listMessages = (url: URL): Response => {
    // Same strict `after` parsing as the /ws replay: only non-negative integer literals.
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw === null ? 0 : parseNonNegativeInt(afterRaw);
    if (after === null) return json(400, { error: "invalid_after" });
    const limitRaw = url.searchParams.get("limit");
    let limit: number | undefined;
    if (limitRaw !== null) {
      const parsedLimit = parsePositiveInt(limitRaw);
      if (parsedLimit === null) return json(400, { error: "invalid_limit" });
      limit = parsedLimit;
    }
    return json(200, { messages: listMessagesSince(db, after, limit) });
  };

  const postApproval = async (approvalId: string, req: Request): Promise<Response> => {
    const parsed = await readJsonBody(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { allow?: unknown; source?: unknown };
    if (typeof body.allow !== "boolean") return json(400, { error: "invalid_body" });
    const source = typeof body.source === "string" && body.source.length > 0 ? body.source : "cli";
    return json(200, orchestrator.resolveApproval(approvalId, body.allow, source));
  };

  const route = async (req: Request, server: Server<WsClientData>): Promise<Response | undefined> => {
    try {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/health") {
        if (req.method === "GET") return json(200, { ok: true });
        return methodNotAllowed();
      }

      if (path === "/ws") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "GET") return methodNotAllowed();
        // Replay request: validate `after` BEFORE upgrading so bad values get
        // a plain HTTP 400 instead of a doomed socket. Absent => live only.
        const afterRaw = url.searchParams.get("after");
        let after: number | null = null;
        if (afterRaw !== null) {
          const parsed = parseNonNegativeInt(afterRaw);
          if (parsed === null) return json(400, { error: "invalid_after" });
          after = parsed;
        }
        const upgraded = server.upgrade(req, {
          data: { unsubscribe: null, after, merger: null },
        });
        if (!upgraded) return json(500, { error: "upgrade_failed" });
        return undefined;
      }

      if (path === "/api/messages") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method === "POST") return await postMessage(req);
        if (req.method === "GET") return listMessages(url);
        return methodNotAllowed();
      }

      if (path === "/api/notice") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        return await postNotice(req);
      }

      if (path === "/api/cron/reload") {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        // The body is never read: the daemon re-reads config.json itself.
        if (opts.reloadCron === undefined) return json(501, { error: "cron_reload_unavailable" });
        const result = opts.reloadCron();
        if (!result.ok) return json(400, { ok: false, error: result.error });
        return json(200, result);
      }

      const approvalMatch = /^\/api\/approvals\/(.+)$/.exec(path);
      if (approvalMatch !== null) {
        if (!isAuthorized(req)) return unauthorized();
        if (req.method !== "POST") return methodNotAllowed();
        return await postApproval(decodeURIComponent(approvalMatch[1]!), req);
      }

      return notFound();
    } catch {
      // Never throw out of fetch.
      return json(500, { error: "internal" });
    }
  };

  const sendFrame = (ws: ServerWebSocket<WsClientData>, frame: unknown): void => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Socket may already be closing; nothing sensible to do.
    }
  };

  const server = Bun.serve<WsClientData>({
    hostname: host,
    port: opts.port,
    fetch: (req, connection) => route(req, connection),
    websocket: {
      open: (ws) => {
        const after = ws.data.after;
        const merger = after === null ? null : createReplayMerger(after);
        ws.data.merger = merger;
        // cli subscribers do not get their own user messages echoed back.
        // This single forwarding path serves both replay and live phases:
        // while the merger is set, live events buffer locally; afterwards they
        // go straight to the socket.
        ws.data.unsubscribe = orchestrator.subscribe((event) => {
          if (ws.data.merger !== null) {
            ws.data.merger.buffer.push(event);
            return;
          }
          sendFrame(ws, { type: "event", event });
        }, { source: "cli" });

        if (merger === null || after === null) return;

        // Subscribe FIRST (above), then read the persisted window: bun:sqlite
        // is synchronous, so no live event can slip between the two steps —
        // anything emitted later lands in the merger buffer and is flushed
        // after the replay, deduplicated against the replayed watermark.
        // Replayed messages are history: cli echo suppression does not apply.
        const { replayed, live } = merger.finish(listMessagesSince(db, after, REPLAY_DEFAULT_LIMIT));
        for (const message of replayed) {
          sendFrame(ws, { type: "event", event: { type: "message", message } });
        }
        const lastId = replayed.length > 0 ? replayed[replayed.length - 1]!.id : after;
        sendFrame(ws, { type: "replay_done", after, lastId });
        for (const event of live) {
          sendFrame(ws, { type: "event", event });
        }
        // From here on, live events forward directly again.
        ws.data.merger = null;
      },
      message: async (ws, message) => {
        if (typeof message !== "string") {
          sendFrame(ws, { type: "error", error: "invalid_json" });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(message);
        } catch {
          sendFrame(ws, { type: "error", error: "invalid_json" });
          return;
        }
        const frame =
          parsed !== null && typeof parsed === "object"
            ? (parsed as { type?: unknown; content?: unknown; command?: unknown; attachments?: unknown })
            : null;
        // The orchestrator touches SQLite: a failing handler must answer the
        // client with an error frame instead of leaving an unhandled rejection.
        try {
          if (frame !== null && frame.type === "message" && typeof frame.content === "string") {
            let attachments: Attachment[] = [];
            if (frame.attachments !== undefined) {
              const parsedAttachments = parseAttachments(frame.attachments);
              if (parsedAttachments === null) {
                sendFrame(ws, { type: "error", error: "invalid_attachments" });
                return;
              }
              attachments = parsedAttachments;
            }
            const result = await orchestrator.handleUserMessage("cli", frame.content, attachments);
            sendFrame(ws, { type: "result", result });
            return;
          }
          if (frame !== null && frame.type === "command" && typeof frame.command === "string") {
            const result = await orchestrator.handleCommand("cli", frame.command);
            sendFrame(ws, { type: "result", result });
            return;
          }
        } catch (err) {
          try {
            opts.onError?.(err);
          } catch {
            // The listener is diagnostic only; never let it break the reply.
          }
          sendFrame(ws, { type: "error", error: "internal" });
          return;
        }
        sendFrame(ws, { type: "error", error: "invalid_json" });
      },
      close: (ws) => {
        ws.data.unsubscribe?.();
        ws.data.unsubscribe = null;
        ws.data.merger = null;
      },
    },
  });

  const displayHost = host === "[::1]" || host === "::1" ? "[::1]" : host;
  const port = server.port ?? 0;
  let closed = false;

  return {
    port,
    url: `http://${displayHost}:${port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await server.stop(true);
      } catch {
        // Already stopped.
      }
    },
  };
}
