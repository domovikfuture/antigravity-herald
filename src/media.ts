// Media helpers (chat-ops spec §3): `MEDIA:/abs/path` directive parsing, the
// image extension → MIME table, attachment metadata and size checks. Pure
// functions plus file-system reads only — nothing here touches the network,
// the database or the ACP connection.

import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Limits (spec §3.1, §3.3, §3.4, §3.6)
// ---------------------------------------------------------------------------

/** `telegram.maxAttachmentBytes` default (20 MB). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 20_000_000;
/** Bot API ceiling; a configured limit above it is clamped down. */
export const HARD_MAX_ATTACHMENT_BYTES = 49_000_000;
/** `telegram.maxInboundBytes` default (20 MB). */
export const DEFAULT_MAX_INBOUND_BYTES = 20_000_000;
/** Largest image the runner base64-encodes into an ACP `ImageContent`. */
export const MAX_IMAGE_PROMPT_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Image table
// ---------------------------------------------------------------------------

const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** MIME type for an image extension (case-insensitive), null otherwise. */
export function imageMimeForPath(filePath: string): string | null {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return IMAGE_MIME[ext] ?? null;
}

/** True for the extensions Telegram sends as photos (spec §3.3). */
export function isImagePath(filePath: string): boolean {
  return imageMimeForPath(filePath) !== null;
}

/** Best-effort MIME for any file: image table first, octet-stream otherwise. */
export function guessMime(filePath: string): string {
  return imageMimeForPath(filePath) ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/** One file handed to the hub with a user message (spec §3.4). */
export interface Attachment {
  /** Absolute path of the saved file. */
  path: string;
  kind: "image" | "document";
  mimeType: string;
  bytes: number;
  /** File name shown to the user and the model. */
  name: string;
}

/** Metadata for an existing regular file; null when it cannot be stat'ed. */
export function describeAttachment(filePath: string): Attachment | null {
  let bytes: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return null;
    bytes = stats.size;
  } catch {
    return null;
  }
  const mime = imageMimeForPath(filePath);
  return {
    path: filePath,
    kind: mime !== null ? "image" : "document",
    mimeType: mime ?? "application/octet-stream",
    bytes,
    name: path.basename(filePath),
  };
}

/** "45 B" / "123 KB" / "1.5 MB" — used in the turn text and notices. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export type FileCheck = { ok: true; bytes: number } | { ok: false; reason: string };

/**
 * Whether a file may be delivered: existing, readable regular file no larger
 * than `maxBytes` (itself capped at the Bot API ceiling).
 */
export function checkDeliverableFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_ATTACHMENT_BYTES,
): FileCheck {
  const limit = Math.min(maxBytes, HARD_MAX_ATTACHMENT_BYTES);
  let bytes: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return { ok: false, reason: "not a regular file" };
    bytes = stats.size;
    accessSync(filePath, constants.R_OK);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { ok: false, reason: code === "ENOENT" ? "not found" : "unreadable" };
  }
  if (bytes > limit) {
    return { ok: false, reason: `too large (${formatBytes(bytes)} > ${formatBytes(limit)})` };
  }
  return { ok: true, bytes };
}

// ---------------------------------------------------------------------------
// Outbound directive (spec §3.1–§3.2)
// ---------------------------------------------------------------------------

const MEDIA_LINE = /^MEDIA:[ \t]*(\S+)[ \t]*(?:.*)$/;

/**
 * Splits `text` into the reply text and the absolute paths named by valid
 * `MEDIA:/abs/path` lines. A line is a directive only when it starts with
 * `MEDIA:` and names an existing regular file of at most `maxBytes`; anything
 * else on the line is ignored. Lines that are not valid directives are left
 * untouched. Honoured ONLY for the hub assistant's final text and cron
 * prompt-job output (spec §3.2) — callers decide, never the channel.
 */
export function parseMediaDirectives(
  text: string,
  options?: { maxBytes?: number },
): { text: string; files: string[] } {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const files: string[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const match = MEDIA_LINE.exec(line.replace(/\r$/, ""));
    const candidate = match?.[1];
    if (candidate !== undefined && candidate.startsWith("/") && checkDeliverableFile(candidate, maxBytes).ok) {
      if (!files.includes(candidate)) files.push(candidate);
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trimEnd(), files };
}

/** One `📎 /abs/path` line per file (what persisted content keeps). */
export function attachmentLines(files: readonly string[]): string {
  return files.map((filePath) => `📎 ${filePath}`).join("\n");
}

/** Persisted content: the reply text followed by the `📎` lines. */
export function renderStoredContent(text: string, files: readonly string[]): string {
  if (files.length === 0) return text;
  const lines = attachmentLines(files);
  return text.length > 0 ? `${text}\n${lines}` : lines;
}

/** The "Attachments saved to disk" block appended to the turn text (spec §3.6). */
export function buildAttachmentNotice(attachments: readonly Attachment[]): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map(
    (attachment) => `- ${attachment.path} (${attachment.mimeType}, ${formatBytes(attachment.bytes)})`,
  );
  return `Attachments saved to disk (open them with your file tools):\n${lines.join("\n")}`;
}
