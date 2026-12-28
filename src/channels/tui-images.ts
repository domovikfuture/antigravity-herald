// Terminal inline image rendering (Kitty Graphics & iTerm2 OSC 1337) and
// pasted/dropped local file path detection for `herald chat`.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_PROMPT_BYTES,
  checkDeliverableFile,
  isImagePath,
} from "../media";

export type TerminalImageProtocol = "kitty" | "iterm2" | "none";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KITTY_CHUNK_SIZE = 4096;
const ITERM2_TERM_PROGRAMS = new Set(["iterm.app", "wezterm", "warpterminal", "vscode", "tabby"]);
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

/**
 * Detects which inline terminal image protocol is supported by the active
 * terminal emulator. Respects explicit `HERALD_TUI_IMAGES=kitty|iterm2|none`.
 */
export function detectImageProtocol(
  env: NodeJS.ProcessEnv = process.env,
  isTTY = Boolean(process.stdout?.isTTY),
): TerminalImageProtocol {
  const override = env.HERALD_TUI_IMAGES?.trim().toLowerCase();
  if (override === "kitty" || override === "iterm2" || override === "none") {
    return override;
  }
  if (!isTTY || env.NO_COLOR !== undefined || (env.TERM ?? "").toLowerCase() === "dumb") {
    return "none";
  }
  const term = (env.TERM ?? "").toLowerCase();
  const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
  if (
    env.KITTY_WINDOW_ID ||
    term === "xterm-kitty" ||
    termProgram === "ghostty" ||
    env.GHOSTTY_RESOURCES_DIR ||
    env.KONSOLE_VERSION
  ) {
    return "kitty";
  }
  if (ITERM2_TERM_PROGRAMS.has(termProgram) || (env.LC_TERMINAL ?? "").toLowerCase() === "iterm2") {
    return "iterm2";
  }
  return "none";
}

function tokenizePathInput(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        current += raw[i + 1]!;
        i += 1;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      current += raw[i + 1]!;
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) return [];
  if (hasToken) tokens.push(current);
  return tokens;
}

function normalizePathToken(token: string): string | null {
  if (token.startsWith("file://")) {
    const rest = token.slice("file://".length).split("#", 1)[0] ?? "";
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      return null;
    }
    if (!decoded.startsWith("/")) return null;
    return path.resolve(decoded);
  }
  if (token.startsWith("~/")) {
    return path.resolve(path.join(os.homedir(), token.slice(2)));
  }
  if (token.startsWith("/")) {
    return path.resolve(token);
  }
  return null;
}

/**
 * Extracts pasted or drag-and-dropped local file paths from raw input.
 * Returns `[]` unless EVERY token looks like a local path (`/`, `~/`, `file://`)
 * AND points to an existing readable regular file within `maxBytes`.
 */
export function extractPastedFilePaths(
  raw: string,
  maxBytes: number = DEFAULT_MAX_ATTACHMENT_BYTES,
): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  // Single unquoted path containing literal spaces (e.g. Finder copy-path).
  if (!trimmed.includes("\n")) {
    const whole = normalizePathToken(trimmed);
    if (whole !== null && checkDeliverableFile(whole, maxBytes).ok) {
      return [whole];
    }
  }
  const tokens = tokenizePathInput(trimmed);
  if (tokens.length === 0) return [];

  const resolved: string[] = [];
  for (const token of tokens) {
    const candidate = normalizePathToken(token);
    if (candidate === null) return [];
    if (!checkDeliverableFile(candidate, maxBytes).ok) return [];
    if (!resolved.includes(candidate)) resolved.push(candidate);
  }
  return resolved;
}

/**
 * Extracts valid existing local image paths referenced by Markdown `![](...)`
 * syntax (absolute paths or `file://` URLs).
 */
export function extractLocalImagePathsFromMarkdown(
  content: string,
  maxBytes: number = MAX_IMAGE_PROMPT_BYTES,
): string[] {
  const found: string[] = [];
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_IMAGE_RE.exec(content)) !== null) {
    const target = match[1];
    if (target === undefined) continue;
    const candidate = normalizePathToken(target);
    if (candidate === null || !isImagePath(candidate)) continue;
    if (!checkDeliverableFile(candidate, maxBytes).ok) continue;
    if (!found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/** Encodes image bytes as an iTerm2 inline image escape sequence (`OSC 1337`). */
export function encodeIterm2Image(bytes: Buffer, fileName: string, cols: number): string {
  const width = Math.max(4, Math.floor(cols));
  const encodedName = Buffer.from(fileName, "utf8").toString("base64");
  const encodedData = bytes.toString("base64");
  return `\x1b]1337;File=name=${encodedName};size=${bytes.byteLength};width=${width};preserveAspectRatio=1;inline=1:${encodedData}\x07`;
}

/** Encodes PNG bytes as a chunked Kitty Graphics Protocol sequence (`APC G`). */
export function encodeKittyPngImage(pngBytes: Buffer, cols: number): string {
  const width = Math.max(4, Math.floor(cols));
  const b64 = pngBytes.toString("base64");
  if (b64.length <= KITTY_CHUNK_SIZE) {
    return `\x1b_Gf=100,a=T,q=2,c=${width},m=0;${b64}\x1b\\`;
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < b64.length; offset += KITTY_CHUNK_SIZE) {
    chunks.push(b64.slice(offset, offset + KITTY_CHUNK_SIZE));
  }
  let out = "";
  for (let i = 0; i < chunks.length; i += 1) {
    const more = i < chunks.length - 1 ? 1 : 0;
    if (i === 0) {
      out += `\x1b_Gf=100,a=T,q=2,c=${width},m=${more};${chunks[i]!}\x1b\\`;
    } else {
      out += `\x1b_Gm=${more};${chunks[i]!}\x1b\\`;
    }
  }
  return out;
}

function isPngBytes(bytes: Buffer): boolean {
  return bytes.byteLength >= PNG_MAGIC.byteLength && bytes.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC);
}

function transcodeWithSips(srcPath: string): Buffer | null {
  if (process.platform !== "darwin") return null;
  let dir: string | null = null;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), "herald-tui-img-"));
    const outPath = path.join(dir, "preview.png");
    const proc = Bun.spawnSync(["sips", "-s", "format", "png", srcPath, "--out", outPath], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return null;
    const png = readFileSync(outPath);
    return isPngBytes(png) ? png : null;
  } catch {
    return null;
  } finally {
    if (dir !== null) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

/**
 * Renders a local image file as an inline terminal escape sequence, or `null`
 * when unsupported, missing, oversized, or not an image.
 */
export function renderInlineTerminalImage(
  filePath: string,
  opts: {
    protocol: TerminalImageProtocol;
    maxCols: number;
    maxBytes?: number;
    transcodeToPng?: (srcPath: string) => Buffer | null;
  },
): string | null {
  if (opts.protocol === "none" || !isImagePath(filePath)) return null;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_PROMPT_BYTES;
  if (!checkDeliverableFile(filePath, maxBytes).ok) return null;

  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch {
    return null;
  }
  if (opts.protocol === "iterm2") {
    return encodeIterm2Image(bytes, path.basename(filePath), opts.maxCols);
  }
  if (isPngBytes(bytes)) {
    return encodeKittyPngImage(bytes, opts.maxCols);
  }
  const pngBytes = opts.transcodeToPng ? opts.transcodeToPng(filePath) : transcodeWithSips(filePath);
  if (pngBytes === null || !isPngBytes(pngBytes)) return null;
  return encodeKittyPngImage(pngBytes, opts.maxCols);
}

/**
 * Extracts an image from the macOS clipboard into `<inboxDir>/clipboard-<ts>.png`
 * using `osascript` (PNG directly, or TIFF transcoded to PNG via `sips`).
 * Returns the saved file path on success, or `null` when unavailable/no image.
 */
export async function saveClipboardImageMac(
  inboxDir: string,
  opts: { platform?: NodeJS.Platform } = {},
): Promise<string | null> {
  if ((opts.platform ?? process.platform) !== "darwin") return null;
  try {
    mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    const ts = Date.now();
    const outPng = path.join(inboxDir, `clipboard-${ts}.png`);
    const escapedPng = outPng.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    // Try direct PNG clipboard class first; fall back to TIFF + sips conversion.
    const pngScript = [
      "try",
      "  set imgData to the clipboard as «class PNGf»",
      `  set f to open for access POSIX file "${escapedPng}" with write permission`,
      "  set eof f to 0",
      "  write imgData to f",
      "  close access f",
      '  return "ok"',
      "on error",
      '  return "none"',
      "end try",
    ].join("\n");
    const pngProc = Bun.spawnSync(["osascript", "-e", pngScript], { stdout: "pipe", stderr: "ignore" });
    if (pngProc.exitCode === 0 && pngProc.stdout.toString().trim() === "ok" && existsSync(outPng) && statSync(outPng).size > 0) {
      chmodSync(outPng, 0o600);
      return outPng;
    }
    rmSync(outPng, { force: true });

    const tmpTiff = path.join(os.tmpdir(), `herald-clip-${ts}.tiff`);
    const escapedTiff = tmpTiff.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const tiffScript = [
      "try",
      "  set imgData to the clipboard as TIFF picture",
      `  set f to open for access POSIX file "${escapedTiff}" with write permission`,
      "  set eof f to 0",
      "  write imgData to f",
      "  close access f",
      '  return "ok"',
      "on error",
      '  return "none"',
      "end try",
    ].join("\n");
    const tiffProc = Bun.spawnSync(["osascript", "-e", tiffScript], { stdout: "pipe", stderr: "ignore" });
    try {
      if (tiffProc.exitCode === 0 && tiffProc.stdout.toString().trim() === "ok" && existsSync(tmpTiff) && statSync(tmpTiff).size > 0) {
        const sips = Bun.spawnSync(["sips", "-s", "format", "png", tmpTiff, "--out", outPng], {
          stdout: "ignore",
          stderr: "ignore",
        });
        if (sips.exitCode === 0 && existsSync(outPng) && statSync(outPng).size > 0) {
          chmodSync(outPng, 0o600);
          return outPng;
        }
      }
    } finally {
      rmSync(tmpTiff, { force: true });
    }
    rmSync(outPng, { force: true });
    return null;
  } catch {
    return null;
  }
}
