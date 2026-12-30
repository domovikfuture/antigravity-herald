// Pure multi-line input editor and terminal key/paste parser for the TUI.
// Zero process.* or socket I/O — all terminal I/O lives in src/channels/tui.ts.

import { StringDecoder } from "node:string_decoder";
import { PASTE_END, PASTE_START, trailingPrefixLength } from "./cli-chat";

export type TuiKey =
  | { type: "paste"; text: string }
  | { type: "enter" }
  | { type: "newline" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "tab" }
  | { type: "escape" }
  | { type: "up" | "down" | "left" | "right" | "home" | "end" | "page_up" | "page_down" }
  | { type: "ctrl"; key: "a" | "c" | "d" | "e" | "k" | "l" | "o" | "r" | "u" | "v" | "w" }
  | { type: "alt"; key: "y" | "n" | "up" | "down" }
  | { type: "text"; text: string };

export interface EditorViewport {
  rows: string[];
  cursorRow: number;
  cursorCol: number;
  totalWrappedRows: number;
}

const COMBINING_MARK_RE = /\p{M}/u;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals / Symbols / Punctuation
    (cp >= 0x3040 && cp <= 0xa4cf) || // Hiragana, Katakana, Hangul Compat, CJK Unified
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbols
    cp === 0x1f004 ||
    cp === 0x1f0cf ||
    (cp >= 0x1f170 && cp <= 0x1f171) ||
    (cp >= 0x1f17e && cp <= 0x1f17f) ||
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) || // Misc Symbols & Pictographs, Emoticons
    (cp >= 0x1f680 && cp <= 0x1f6ff) || // Transport & Map Symbols
    (cp >= 0x1f900 && cp <= 0x1f9ff) || // Supplemental Symbols & Pictographs
    (cp >= 0x1fa00 && cp <= 0x1faff) || // Symbols & Pictographs Extended-A
    (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Unified Ideographs Ext B-F
    (cp >= 0x30000 && cp <= 0x3fffd) // CJK Unified Ideographs Ext G+
  );
}

/** Terminal display cell width for a single Unicode code point (0, 1, or 2). */
export function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    cp === 0x00ad ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0xfeff ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    COMBINING_MARK_RE.test(ch)
  ) {
    return 0;
  }
  return isWideCodePoint(cp) ? 2 : 1;
}

/** Sum of terminal display cell widths across all code points in `text`. */
export function stringDisplayWidth(text: string): number {
  const cps = [...text];
  let width = 0;
  for (let i = 0; i < cps.length; i += 1) {
    const ch = cps[i]!;
    const cp = ch.codePointAt(0)!;
    const chW = charDisplayWidth(ch);
    // VS16 (U+FE0F) promotes narrow symbol bases >= U+2000 to emoji width 2 on macOS/iTerm2.
    if (chW === 1 && cp >= 0x2000 && cps[i + 1] === "\uFE0F") {
      width += 2;
      i += 1;
      continue;
    }
    width += chW;
  }
  return width;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function lineLength(line: string): number {
  return [...line].length;
}

const DEFAULT_MAX_HISTORY = 100;

/**
 * Pure multi-line text editor with code-point safe cursor movement, history
 * navigation (preserving the active draft), and soft-wrapping viewport slicing.
 */
export class MultiLineEditor {
  private lines: string[] = [""];
  private row = 0;
  private col = 0;
  private history: string[] = [];
  private historyIndex: number | null = null;
  private savedDraft: string | null = null;
  private readonly maxHistory: number;

  constructor(options?: { maxHistory?: number }) {
    this.maxHistory = options?.maxHistory ?? DEFAULT_MAX_HISTORY;
  }

  get value(): string {
    return this.lines.join("\n");
  }

  get isEmpty(): boolean {
    return this.lines.length === 1 && this.lines[0]!.length === 0;
  }

  /** Returns the code point immediately left of the cursor on the current line, or `""`. */
  charBeforeCursor(): string {
    if (this.col <= 0) return "";
    const cps = [...this.lines[this.row]!];
    return cps[this.col - 1] ?? "";
  }

  /** Counts consecutive `\` code points immediately left of the cursor on the current line. */
  trailingBackslashesBeforeCursor(): number {
    if (this.col <= 0) return 0;
    const cps = [...this.lines[this.row]!];
    let count = 0;
    for (let i = this.col - 1; i >= 0 && cps[i] === "\\"; i -= 1) {
      count += 1;
    }
    return count;
  }

  clear(): void {
    this.lines = [""];
    this.row = 0;
    this.col = 0;
    this.historyIndex = null;
    this.savedDraft = null;
  }

  setValue(text: string): void {
    this.historyIndex = null;
    this.savedDraft = null;
    this.loadLines(normalizeLineEndings(text));
  }

  insertText(text: string): void {
    if (text.length === 0) return;
    this.exitHistoryEdit();
    const parts = normalizeLineEndings(text).split("\n");
    const cps = [...this.lines[this.row]!];
    const before = cps.slice(0, this.col).join("");
    const after = cps.slice(this.col).join("");

    if (parts.length === 1) {
      this.lines[this.row] = before + parts[0]! + after;
      this.col += lineLength(parts[0]!);
      return;
    }

    const first = before + parts[0]!;
    const middle = parts.slice(1, -1);
    const tailPart = parts[parts.length - 1]!;
    const last = tailPart + after;
    this.lines.splice(this.row, 1, first, ...middle, last);
    this.row += parts.length - 1;
    this.col = lineLength(tailPart);
  }

  insertNewline(): void {
    this.insertText("\n");
  }

  backspace(): void {
    if (this.col > 0) {
      const cps = [...this.lines[this.row]!];
      cps.splice(this.col - 1, 1);
      this.lines[this.row] = cps.join("");
      this.col -= 1;
      this.exitHistoryEdit();
    } else if (this.row > 0) {
      const prev = this.lines[this.row - 1]!;
      const curr = this.lines[this.row]!;
      this.lines.splice(this.row - 1, 2, prev + curr);
      this.row -= 1;
      this.col = lineLength(prev);
      this.exitHistoryEdit();
    }
  }

  deleteForward(): void {
    const cps = [...this.lines[this.row]!];
    if (this.col < cps.length) {
      cps.splice(this.col, 1);
      this.lines[this.row] = cps.join("");
      this.exitHistoryEdit();
    } else if (this.row < this.lines.length - 1) {
      const curr = this.lines[this.row]!;
      const next = this.lines[this.row + 1]!;
      this.lines.splice(this.row, 2, curr + next);
      this.exitHistoryEdit();
    }
  }

  deleteWordLeft(): void {
    if (this.col === 0) {
      if (this.row > 0) this.backspace();
      return;
    }
    const cps = [...this.lines[this.row]!];
    let idx = this.col;
    while (idx > 0 && /\s/.test(cps[idx - 1]!)) idx -= 1;
    while (idx > 0 && !/\s/.test(cps[idx - 1]!)) idx -= 1;
    cps.splice(idx, this.col - idx);
    this.lines[this.row] = cps.join("");
    this.col = idx;
    this.exitHistoryEdit();
  }

  clearLine(): void {
    if (this.lines[this.row]!.length === 0) return;
    this.lines[this.row] = "";
    this.col = 0;
    this.exitHistoryEdit();
  }

  killToEnd(): void {
    const cps = [...this.lines[this.row]!];
    if (this.col < cps.length) {
      this.lines[this.row] = cps.slice(0, this.col).join("");
      this.exitHistoryEdit();
    } else if (this.row < this.lines.length - 1) {
      const curr = this.lines[this.row]!;
      const next = this.lines[this.row + 1]!;
      this.lines.splice(this.row, 2, curr + next);
      this.exitHistoryEdit();
    }
  }

  moveLeft(): void {
    if (this.col > 0) {
      this.col -= 1;
    } else if (this.row > 0) {
      this.row -= 1;
      this.col = lineLength(this.lines[this.row]!);
    }
  }

  moveRight(): void {
    const len = lineLength(this.lines[this.row]!);
    if (this.col < len) {
      this.col += 1;
    } else if (this.row < this.lines.length - 1) {
      this.row += 1;
      this.col = 0;
    }
  }

  moveHome(): void {
    this.col = 0;
  }

  moveEnd(): void {
    this.col = lineLength(this.lines[this.row]!);
  }

  moveUp(): void {
    if (this.row > 0) {
      this.row -= 1;
      const len = lineLength(this.lines[this.row]!);
      if (this.col > len) this.col = len;
      return;
    }
    if (this.history.length === 0) return;
    if (this.historyIndex === null) {
      this.savedDraft = this.value;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex -= 1;
    } else {
      return;
    }
    this.loadLines(this.history[this.historyIndex]!);
  }

  moveDown(): void {
    if (this.row < this.lines.length - 1) {
      this.row += 1;
      const len = lineLength(this.lines[this.row]!);
      if (this.col > len) this.col = len;
      return;
    }
    if (this.historyIndex === null) return;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      this.loadLines(this.history[this.historyIndex]!, "first");
    } else {
      const draft = this.savedDraft ?? "";
      this.historyIndex = null;
      this.savedDraft = null;
      this.loadLines(draft);
    }
  }

  /**
   * Pre-populates prompt history (oldest -> newest) from persisted chat
   * messages without overwriting any entries already typed in this session or
   * disturbing the current draft.
   */
  seedHistory(entries: readonly string[]): void {
    const cleaned: string[] = [];
    for (const raw of entries) {
      const trimmed = raw.trim();
      if (trimmed.length === 0) continue;
      if (cleaned[cleaned.length - 1] === trimmed) continue;
      cleaned.push(trimmed);
    }
    if (cleaned.length === 0) return;
    const merged = [...cleaned];
    for (const existing of this.history) {
      if (merged[merged.length - 1] === existing) continue;
      merged.push(existing);
    }
    this.history = merged.length > this.maxHistory ? merged.slice(merged.length - this.maxHistory) : merged;
  }

  submit(): string {
    const trimmed = this.value.trim();
    if (trimmed.length > 0 && this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > this.maxHistory) {
        this.history.shift();
      }
    }
    this.clear();
    return trimmed;
  }

  renderViewport(width: number, maxRows: number): EditorViewport {
    const safeWidth = Math.max(1, Math.floor(width));
    const safeMaxRows = Math.max(1, Math.floor(maxRows));
    const allRows: string[] = [];
    let absCursorRow = 0;
    let absCursorCol = 0;

    for (let lineIdx = 0; lineIdx < this.lines.length; lineIdx += 1) {
      const cps = [...this.lines[lineIdx]!];
      const isCursorLine = lineIdx === this.row;
      let rowText = "";
      let rowWidth = 0;

      for (let i = 0; i < cps.length; i += 1) {
        const rawCh = cps[i]!;
        const piece = rawCh === "\t" ? "  " : rawCh;
        const pieceWidth = rawCh === "\t" ? 2 : charDisplayWidth(rawCh);
        if (rowWidth > 0 && rowWidth + pieceWidth > safeWidth) {
          allRows.push(rowText);
          rowText = "";
          rowWidth = 0;
        }
        if (isCursorLine && i === this.col) {
          absCursorRow = allRows.length;
          absCursorCol = rowWidth;
        }
        rowText += piece;
        rowWidth += pieceWidth;
      }

      if (isCursorLine && this.col >= cps.length) {
        absCursorRow = allRows.length;
        absCursorCol = rowWidth;
      }
      allRows.push(rowText);
    }

    const totalWrappedRows = allRows.length;
    let start = 0;
    if (totalWrappedRows > safeMaxRows) {
      if (absCursorRow >= safeMaxRows) {
        start = absCursorRow - safeMaxRows + 1;
      }
      if (start + safeMaxRows > totalWrappedRows) {
        start = totalWrappedRows - safeMaxRows;
      }
    }

    return {
      rows: allRows.slice(start, start + safeMaxRows),
      cursorRow: absCursorRow - start,
      cursorCol: absCursorCol,
      totalWrappedRows,
    };
  }

  private exitHistoryEdit(): void {
    this.historyIndex = null;
    this.savedDraft = null;
  }

  private loadLines(text: string, cursorLine: "first" | "last" = "last"): void {
    const split = text.split("\n");
    this.lines = split.length > 0 ? split : [""];
    this.row = cursorLine === "first" ? 0 : this.lines.length - 1;
    this.col = lineLength(this.lines[this.row]!);
  }
}

// ---------------------------------------------------------------------------
// Terminal key & bracketed-paste parser
// ---------------------------------------------------------------------------

const CTRL_KEYS = new Map<number, "a" | "c" | "d" | "e" | "k" | "l" | "o" | "r" | "u" | "v" | "w">([
  [0x01, "a"],
  [0x03, "c"],
  [0x04, "d"],
  [0x05, "e"],
  [0x0b, "k"],
  [0x0c, "l"],
  [0x0f, "o"],
  [0x12, "r"],
  [0x15, "u"],
  [0x16, "v"],
  [0x17, "w"],
]);

const KITTY_CSI_U = new Map<string, TuiKey>([
  ["13;2", { type: "newline" }],
  ["13;3", { type: "newline" }],
  ["13;5", { type: "newline" }],
  ["106;5", { type: "newline" }],
  ["13", { type: "enter" }],
  ["57414", { type: "enter" }],
  ["57414;2", { type: "newline" }],
  ["57414;3", { type: "newline" }],
  ["57414;5", { type: "newline" }],
  ["27", { type: "escape" }],
  ["9", { type: "tab" }],
  ["127", { type: "backspace" }],
  ["127;2", { type: "backspace" }],
  ["127;3", { type: "ctrl", key: "w" }],
  ["127;5", { type: "ctrl", key: "w" }],
  ["8;5", { type: "ctrl", key: "w" }],
  ["97;5", { type: "ctrl", key: "a" }],
  ["99;5", { type: "ctrl", key: "c" }],
  ["100;5", { type: "ctrl", key: "d" }],
  ["101;5", { type: "ctrl", key: "e" }],
  ["107;5", { type: "ctrl", key: "k" }],
  ["108;5", { type: "ctrl", key: "l" }],
  ["111;5", { type: "ctrl", key: "o" }],
  ["114;5", { type: "ctrl", key: "r" }],
  ["117;5", { type: "ctrl", key: "u" }],
  ["118;5", { type: "ctrl", key: "v" }],
  ["119;5", { type: "ctrl", key: "w" }],
  ["121;3", { type: "alt", key: "y" }],
  ["121;4", { type: "alt", key: "y" }],
  ["110;3", { type: "alt", key: "n" }],
  ["110;4", { type: "alt", key: "n" }],
]);

const SS3_KEYS = new Map<string, TuiKey>([
  ["A", { type: "up" }],
  ["B", { type: "down" }],
  ["C", { type: "right" }],
  ["D", { type: "left" }],
  ["H", { type: "home" }],
  ["F", { type: "end" }],
]);

/** Fallback map from Russian JCuken lowercase codepoints to US-QWERTY base keys for Ctrl/Alt shortcuts. */
const CYRILLIC_TO_LATIN_KEY = new Map<number, number>([
  [1092, 97], // ф -> a
  [1089, 99], // с -> c
  [1074, 100], // в -> d
  [1091, 101], // у -> e
  [1086, 106], // о -> j
  [1083, 107], // л -> k
  [1076, 108], // д -> l
  [1097, 111], // щ -> o
  [1082, 114], // к -> r
  [1075, 117], // г -> u
  [1084, 118], // м -> v
  [1094, 119], // ц -> w
  [1085, 121], // н -> y
  [1090, 110], // т -> n
]);

function stripKittyLockBits(modStr: string): string {
  if (modStr === "") return "";
  const n = Number.parseInt(modStr, 10);
  if (!Number.isFinite(n) || n < 1) return modStr;
  // Strip CapsLock (64) and NumLock (128) bits from Kitty modifier encoding.
  const cleaned = 1 + ((n - 1) & ~(64 | 128));
  return String(cleaned);
}

function parseKittyCsiU(body: string): TuiKey | null {
  const direct = KITTY_CSI_U.get(body);
  if (direct !== undefined) return direct;

  const semiIdx = body.indexOf(";");
  const codePart = semiIdx >= 0 ? body.slice(0, semiIdx) : body;
  const modPart = semiIdx >= 0 ? body.slice(semiIdx + 1) : "";

  let mod = modPart;
  const modColon = modPart.indexOf(":");
  if (modColon >= 0) {
    const eventType = modPart.slice(modColon + 1);
    // Ignore key-release events (Kitty event type 3).
    if (eventType === "3") return null;
    mod = modPart.slice(0, modColon);
  }
  mod = stripKittyLockBits(mod);
  const suffix = mod.length > 0 && mod !== "1" ? `;${mod}` : "";

  const codeParts = codePart.split(":");
  const primary = codeParts[0] ?? "";
  const base = codeParts[2] ?? "";

  if (primary.length > 0) {
    const byPrimary = KITTY_CSI_U.get(`${primary}${suffix}`);
    if (byPrimary !== undefined) return byPrimary;
  }
  if (base.length > 0) {
    const byBase = KITTY_CSI_U.get(`${base}${suffix}`);
    if (byBase !== undefined) return byBase;
  }
  if ((mod === "5" || mod === "3" || mod === "4") && primary.length > 0) {
    const cp = Number.parseInt(primary, 10);
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      const lowerCp = String.fromCodePoint(cp).toLowerCase().codePointAt(0);
      const latin = lowerCp !== undefined ? CYRILLIC_TO_LATIN_KEY.get(lowerCp) : undefined;
      if (latin !== undefined) {
        return KITTY_CSI_U.get(`${latin};${mod}`) ?? null;
      }
    }
  }
  return null;
}

function normalizeCsiNavMod(body: string): { mod: string | null } {
  if (body === "") return { mod: "" };
  const parts = body.split(";");
  if (parts.length !== 2) return { mod: null };
  const modPart = parts[1] ?? "";
  const colonIdx = modPart.indexOf(":");
  if (colonIdx >= 0) {
    const eventType = modPart.slice(colonIdx + 1);
    if (eventType === "3") return { mod: null };
    return { mod: stripKittyLockBits(modPart.slice(0, colonIdx)) };
  }
  return { mod: stripKittyLockBits(modPart) };
}

function parseCsi(seq: string): TuiKey | null {
  const body = seq.slice(2, -1);
  const final = seq[seq.length - 1]!;

  switch (final) {
    case "A": {
      const { mod } = normalizeCsiNavMod(body);
      if (mod === "" || mod === "1") return { type: "up" };
      if (mod === "3") return { type: "alt", key: "up" };
      return null;
    }
    case "B": {
      const { mod } = normalizeCsiNavMod(body);
      if (mod === "" || mod === "1") return { type: "down" };
      if (mod === "3") return { type: "alt", key: "down" };
      return null;
    }
    case "C": {
      const { mod } = normalizeCsiNavMod(body);
      return mod === "" || mod === "1" ? { type: "right" } : null;
    }
    case "D": {
      const { mod } = normalizeCsiNavMod(body);
      return mod === "" || mod === "1" ? { type: "left" } : null;
    }
    case "H": {
      const { mod } = normalizeCsiNavMod(body);
      return mod === "" || mod === "1" ? { type: "home" } : null;
    }
    case "F": {
      const { mod } = normalizeCsiNavMod(body);
      return mod === "" || mod === "1" ? { type: "end" } : null;
    }
    case "~":
      if (body === "1" || body === "7") return { type: "home" };
      if (body === "3") return { type: "delete" };
      if (body === "4" || body === "8") return { type: "end" };
      if (body === "5") return { type: "page_up" };
      if (body === "6") return { type: "page_down" };
      if (body.startsWith("27;")) {
        const parts = body.split(";");
        if (parts.length === 3 && parts[0] === "27" && parts[2] === "13") {
          const modPart = parts[1] ?? "";
          const colonIdx = modPart.indexOf(":");
          let rawMod = modPart;
          if (colonIdx >= 0) {
            if (modPart.slice(colonIdx + 1) === "3") return null;
            rawMod = modPart.slice(0, colonIdx);
          }
          const cleanedMod = stripKittyLockBits(rawMod);
          if (cleanedMod === "2" || cleanedMod === "3" || cleanedMod === "5") {
            return { type: "newline" };
          }
        }
      }
      return null;
    case "u":
      return parseKittyCsiU(body);
    default:
      return null;
  }
}

export interface KeyParser {
  feed(chunk: Buffer | string): void;
  flush(): void;
  dispose(): void;
}

/**
 * Parses raw terminal stdin bytes/strings into typed `TuiKey` events,
 * capturing bracketed paste blocks across chunk boundaries and flushing a lone
 * Escape after `escapeFlushMs`.
 */
export function createKeyParser(
  onKey: (key: TuiKey) => void,
  options?: { escapeFlushMs?: number },
): KeyParser {
  const escapeFlushMs = options?.escapeFlushMs ?? 25;
  const decoder = new StringDecoder("utf8");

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
      if (pending === "\x1b") onKey({ type: "escape" });
    }, escapeFlushMs);
  };

  const processText = (input: string): void => {
    if (input.length === 0) return;
    let data = tail + input;
    tail = "";
    clearFlushTimer();

    while (data.length > 0) {
      if (inPaste) {
        const endIdx = data.indexOf(PASTE_END);
        if (endIdx >= 0) {
          pasteBuf += data.slice(0, endIdx);
          const normalized = normalizeLineEndings(pasteBuf);
          inPaste = false;
          pasteBuf = "";
          data = data.slice(endIdx + PASTE_END.length);
          onKey({ type: "paste", text: normalized });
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

      let i = 0;
      let enteredPaste = false;
      while (i < data.length) {
        const code = data.charCodeAt(i);
        if (code === 0x1b) {
          const rest = data.slice(i);
          if (rest.startsWith(PASTE_START)) {
            inPaste = true;
            pasteBuf = "";
            data = rest.slice(PASTE_START.length);
            enteredPaste = true;
            break;
          }
          if (rest.length < PASTE_START.length && trailingPrefixLength(rest, PASTE_START) === rest.length) {
            tail = rest;
            scheduleEscapeFlush();
            return;
          }
          if (rest.length === 1) {
            tail = rest;
            scheduleEscapeFlush();
            return;
          }
          const next = rest[1]!;
          if (next === "[") {
            let j = 2;
            let complete = false;
            while (j < rest.length) {
              const b = rest.charCodeAt(j);
              if (b >= 0x40 && b <= 0x7e) {
                const key = parseCsi(rest.slice(0, j + 1));
                if (key !== null) onKey(key);
                i += j + 1;
                complete = true;
                break;
              }
              if (b >= 0x20 && b <= 0x3f) {
                j += 1;
                continue;
              }
              // Aborted/invalid CSI sequence: drop prefix and resume at `j`.
              i += j;
              complete = true;
              break;
            }
            if (!complete) {
              tail = rest;
              scheduleEscapeFlush();
              return;
            }
            continue;
          }
          if (next === "O") {
            if (rest.length < 3) {
              tail = rest;
              scheduleEscapeFlush();
              return;
            }
            const key = SS3_KEYS.get(rest[2]!);
            if (key !== undefined) onKey(key);
            i += 3;
            continue;
          }
          if (next === "\r" || next === "\n") {
            onKey({ type: "newline" });
            i += 2;
            continue;
          }
          if (next === "\x7f" || next === "\x08") {
            onKey({ type: "ctrl", key: "w" });
            i += 2;
            continue;
          }
          if (next === "y" || next === "Y") {
            onKey({ type: "alt", key: "y" });
            i += 2;
            continue;
          }
          if (next === "n" || next === "N") {
            onKey({ type: "alt", key: "n" });
            i += 2;
            continue;
          }
          if (next === "\x1b") {
            onKey({ type: "escape" });
            i += 1;
            continue;
          }
          // Ignore unrecognized Alt/escape pair without emitting raw garbage.
          i += 2;
          continue;
        }

        if (code === 0x0d) {
          onKey({ type: "enter" });
          i += 1;
          continue;
        }
        if (code === 0x0a) {
          onKey({ type: "newline" });
          i += 1;
          continue;
        }
        if (code === 0x7f || code === 0x08) {
          onKey({ type: "backspace" });
          i += 1;
          continue;
        }
        if (code === 0x09) {
          onKey({ type: "tab" });
          i += 1;
          continue;
        }
        const ctrl = CTRL_KEYS.get(code);
        if (ctrl !== undefined) {
          onKey({ type: "ctrl", key: ctrl });
          i += 1;
          continue;
        }
        if (code < 0x20) {
          i += 1;
          continue;
        }

        const start = i;
        while (i < data.length) {
          const c = data.charCodeAt(i);
          if (c < 0x20 || c === 0x7f) break;
          i += 1;
        }
        onKey({ type: "text", text: data.slice(start, i) });
      }

      if (!enteredPaste) return;
    }
  };

  return {
    feed(chunk: Buffer | string): void {
      if (disposed) return;
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      processText(text);
    },
    flush(): void {
      if (disposed) return;
      clearFlushTimer();
      const rest = decoder.end();
      if (rest.length > 0) processText(rest);
      clearFlushTimer();
      if (!inPaste && tail.length > 0) {
        const pending = tail;
        tail = "";
        if (pending === "\x1b") onKey({ type: "escape" });
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearFlushTimer();
      tail = "";
      pasteBuf = "";
      inPaste = false;
    },
  };
}
