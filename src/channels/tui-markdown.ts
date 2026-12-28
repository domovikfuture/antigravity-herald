// Pure ANSI sanitization, display-width layout, and Markdown renderer
// (including framed code blocks, blockquotes, lists, and Unicode pipe tables).

import { charDisplayWidth, stringDisplayWidth } from "./tui-editor";
import { createTheme, type TuiTheme } from "./tui-theme";

const RESET = "\x1b[0m";
const OSC8_CLOSE = "\x1b]8;;\x1b\\";
const MIN_TABLE_COL_WIDTH = 4;
const FILE_LINE_FRAGMENT_RE = /#L(\d+)(?:-L?(\d+))?$/;

// Matches CSI (incl. SGR) and OSC escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_TOKEN_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// eslint-disable-next-line no-control-regex
const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// Strips untrusted OSC/DCS/APC/PM/SOS/CSI/ESC sequences and C0/C1 controls (keeps \t, \n, \r).
// eslint-disable-next-line no-control-regex
const UNTRUSTED_ESCAPE_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[P^_X][\s\S]*?(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\x1b|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;

type TableAlign = "left" | "center" | "right";

// ---------------------------------------------------------------------------
// ANSI sanitization, width, truncation, wrapping
// ---------------------------------------------------------------------------

/**
 * Strips untrusted ANSI CSI, OSC, DCS/APC/PM/SOS, bare ESC, and C0/C1 control
 * sequences (preserving `\t`, `\n`, `\r`) before the TUI applies its own SGR.
 */
export function stripTerminalEscapes(text: string): string {
  return text.replace(UNTRUSTED_ESCAPE_RE, "");
}

/** Strips untrusted terminal escapes and collapses tabs/newlines into single spaces. */
export function sanitizeSingleLine(text: string): string {
  return stripTerminalEscapes(text).replace(/[\r\n\t]+/g, " ");
}

/** Visible terminal cell width of `str` after stripping ANSI escape sequences. */
export function visibleWidth(str: string): number {
  return stringDisplayWidth(str.replace(ANSI_STRIP_RE, ""));
}

function updateActiveSgr(activeSgr: string, seq: string): string {
  if (!seq.startsWith("\x1b[") || !seq.endsWith("m")) return activeSgr;
  if (seq === "\x1b[0m" || seq === "\x1b[m") return "";
  return activeSgr + seq;
}

function updateActiveOsc8(activeOsc8: string, seq: string): string {
  if (!seq.startsWith("\x1b]8;;")) return activeOsc8;
  if (seq === OSC8_CLOSE || seq === "\x1b]8;;\x07") return "";
  return seq;
}

function closeStyledSegment(text: string, activeSgr: string, activeOsc8 = ""): string {
  let out = text;
  if (activeOsc8.length > 0) out += OSC8_CLOSE;
  if (activeSgr.length > 0) out += RESET;
  return out;
}

/** Truncates an ANSI-styled line to at most `maxWidth` terminal display cells. */
export function truncateAnsi(line: string, maxWidth: number): string {
  const safeMax = Math.max(0, Math.floor(maxWidth));
  if (safeMax === 0) return "";
  if (visibleWidth(line) <= safeMax) return line;
  if (safeMax === 1) return "…";

  const target = safeMax - 1;
  let out = "";
  let width = 0;
  let activeSgr = "";
  let activeOsc8 = "";
  let lastIndex = 0;

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  const pushText = (chunk: string): boolean => {
    for (const ch of chunk) {
      const chWidth = charDisplayWidth(ch);
      if (width + chWidth > target) return false;
      out += ch;
      width += chWidth;
    }
    return true;
  };

  while ((match = ANSI_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex && !pushText(line.slice(lastIndex, match.index))) {
      return `${out}…${activeOsc8.length > 0 ? OSC8_CLOSE : ""}${activeSgr.length > 0 ? RESET : ""}`;
    }
    const seq = match[0];
    out += seq;
    activeSgr = updateActiveSgr(activeSgr, seq);
    activeOsc8 = updateActiveOsc8(activeOsc8, seq);
    lastIndex = match.index + seq.length;
  }

  if (lastIndex < line.length) {
    pushText(line.slice(lastIndex));
  }
  return `${out}…${activeOsc8.length > 0 ? OSC8_CLOSE : ""}${activeSgr.length > 0 ? RESET : ""}`;
}

/**
 * Soft-wraps a single line containing ANSI escape sequences to `width` display
 * cells, closing and re-opening active SGR and OSC 8 hyperlink styling across
 * every wrapped row.
 */
export function wrapAnsiLine(line: string, width: number): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  if (line.length === 0) return [""];

  const rows: string[] = [];
  let row = "";
  let rowWidth = 0;
  let activeSgr = "";
  let activeOsc8 = "";
  let lastSpace: {
    rowBefore: string;
    sgrAtSpace: string;
    osc8AtSpace: string;
    after: string;
    afterWidth: number;
  } | null = null;

  const pushSeq = (seq: string): void => {
    row += seq;
    if (lastSpace !== null) lastSpace.after += seq;
    activeSgr = updateActiveSgr(activeSgr, seq);
    activeOsc8 = updateActiveOsc8(activeOsc8, seq);
  };

  const pushChar = (ch: string): void => {
    const chWidth = charDisplayWidth(ch);
    const isSpace = ch === " ";

    if (rowWidth > 0 && rowWidth + chWidth > safeWidth) {
      if (isSpace) {
        rows.push(closeStyledSegment(row, activeSgr, activeOsc8));
        row = activeSgr + activeOsc8;
        rowWidth = 0;
        lastSpace = null;
        return;
      }
      if (lastSpace !== null && lastSpace.afterWidth + chWidth <= safeWidth) {
        rows.push(closeStyledSegment(lastSpace.rowBefore, lastSpace.sgrAtSpace, lastSpace.osc8AtSpace));
        row = lastSpace.sgrAtSpace + lastSpace.osc8AtSpace + lastSpace.after + ch;
        rowWidth = lastSpace.afterWidth + chWidth;
        lastSpace = null;
        return;
      }
      rows.push(closeStyledSegment(row, activeSgr, activeOsc8));
      row = activeSgr + activeOsc8 + ch;
      rowWidth = chWidth;
      lastSpace = null;
      return;
    }

    if (isSpace && rowWidth > 0) {
      lastSpace = {
        rowBefore: row,
        sgrAtSpace: activeSgr,
        osc8AtSpace: activeOsc8,
        after: "",
        afterWidth: 0,
      };
      row += ch;
      rowWidth += chWidth;
      return;
    }

    row += ch;
    rowWidth += chWidth;
    if (lastSpace !== null) {
      lastSpace.after += ch;
      lastSpace.afterWidth += chWidth;
    }
  };

  let lastIndex = 0;
  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      for (const ch of line.slice(lastIndex, match.index)) pushChar(ch);
    }
    pushSeq(match[0]);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < line.length) {
    for (const ch of line.slice(lastIndex)) pushChar(ch);
  }

  if (row.length > 0 || rows.length === 0) {
    rows.push(closeStyledSegment(row, activeSgr, activeOsc8));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Inline Markdown helpers
// ---------------------------------------------------------------------------

function extractStylePrefix(styleFn: (text: string) => string): string {
  const probe = styleFn("\0");
  const idx = probe.indexOf("\0");
  return idx >= 0 ? probe.slice(0, idx) : "";
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function findSingleDelimiter(text: string, from: number, marker: "*" | "_"): number {
  let pos = text.indexOf(marker, from);
  while (pos >= 0) {
    const prev = text[pos - 1];
    const next = text[pos + 1];
    const validEnd = prev !== undefined && !/\s/.test(prev);
    const validMarker =
      marker === "*" ? prev !== "*" && next !== "*" : !isWordChar(next);
    if (validEnd && validMarker) return pos;
    pos = text.indexOf(marker, pos + 1);
  }
  return -1;
}

function parseMarkdownLink(text: string, start: number): { label: string; url: string; end: number } | null {
  let depth = 0;
  let labelEnd = -1;
  for (let idx = start; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        labelEnd = idx;
        break;
      }
    }
  }
  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return null;
  const urlStart = labelEnd + 2;
  let parenDepth = 1;
  let urlEnd = -1;
  for (let idx = urlStart; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        urlEnd = idx;
        break;
      }
    }
  }
  if (urlEnd === -1) return null;
  const url = text.slice(urlStart, urlEnd);
  if (url.length === 0 || /\s/.test(url)) return null;
  return {
    label: text.slice(start + 1, labelEnd),
    url,
    end: urlEnd + 1,
  };
}

function isSafeLinkUrl(url: string): "file" | "http" | null {
  if (/[\x00-\x1f\x7f\s]/.test(url)) return null;
  if (url.startsWith("file://")) return "file";
  if (url.startsWith("https://") || url.startsWith("http://")) return "http";
  return null;
}

function formatFileLinkDisplay(label: string, url: string): string {
  const match = FILE_LINE_FRAGMENT_RE.exec(url);
  if (!match) return label;
  const startLine = match[1]!;
  const endLine = match[2];
  if (label.includes(`:${startLine}`)) return label;
  return endLine !== undefined ? `${label}:${startLine}-${endLine}` : `${label}:${startLine}`;
}

function renderBoldContent(boldText: string, boldOpen: string, theme: TuiTheme): string {
  if (!boldText.includes("`")) return `${boldOpen}${boldText}`;
  let out = "";
  let i = 0;
  while (i < boldText.length) {
    if (boldText[i] === "`") {
      const end = boldText.indexOf("`", i + 1);
      if (end > i + 1) {
        const code = boldText.slice(i + 1, end);
        out += `${boldOpen}${theme.sky(code)}`;
        i = end + 1;
        continue;
      }
    }
    const nextTick = boldText.indexOf("`", i);
    if (nextTick === -1) {
      out += `${boldOpen}${boldText.slice(i)}`;
      break;
    }
    out += `${boldOpen}${boldText.slice(i, nextTick)}`;
    i = nextTick;
  }
  return out;
}

function renderInlineMarkdown(text: string, baseStyle: string, theme: TuiTheme): string {
  if (text.length === 0) return "";
  const boldOpen = theme.depth === "none" ? "" : "\x1b[1m";
  const italicOpen = theme.depth === "none" ? "" : "\x1b[3m";
  const underlineOpen = theme.depth === "none" ? "" : "\x1b[4m";
  const reset = theme.reset;
  let out = baseStyle;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // Inline code takes precedence so delimiters inside backticks stay literal.
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        const code = text.slice(i + 1, end);
        out += `${reset}${theme.sky(code)}${baseStyle}`;
        i = end + 1;
        continue;
      }
    }

    // Markdown links: [label](url)
    if (ch === "[") {
      const link = parseMarkdownLink(text, i);
      if (link !== null) {
        const scheme = isSafeLinkUrl(link.url);
        if (scheme === "file") {
          const display = formatFileLinkDisplay(link.label, link.url);
          if (theme.depth === "none") {
            out += display;
          } else {
            out += `${reset}\x1b]8;;${link.url}\x1b\\${underlineOpen}${theme.sky(display)}${OSC8_CLOSE}${baseStyle}`;
          }
        } else if (scheme === "http") {
          if (theme.depth === "none") {
            out += link.label === link.url ? link.label : `${link.label} (${link.url})`;
          } else {
            out += `${reset}\x1b]8;;${link.url}\x1b\\${underlineOpen}${theme.sky(link.label)}${OSC8_CLOSE}${baseStyle}`;
          }
        } else {
          out += link.label;
        }
        i = link.end;
        continue;
      }
    }

    // Bold (**...**) with nested inline code support.
    if (ch === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        const boldText = text.slice(i + 2, end);
        out += `${renderBoldContent(boldText, boldOpen, theme)}${reset}${baseStyle}`;
        i = end + 2;
        continue;
      }
    }

    // Italic (*...*)
    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] !== undefined && !/\s/.test(text[i + 1]!)) {
      const end = findSingleDelimiter(text, i + 1, "*");
      if (end > i) {
        const italicText = text.slice(i + 1, end);
        out += `${italicOpen}${italicText}${reset}${baseStyle}`;
        i = end + 1;
        continue;
      }
    }

    // Italic (_..._), ignoring snake_case identifiers.
    if (
      ch === "_" &&
      !isWordChar(text[i - 1]) &&
      text[i + 1] !== undefined &&
      text[i + 1] !== "_" &&
      !/\s/.test(text[i + 1]!)
    ) {
      const end = findSingleDelimiter(text, i + 1, "_");
      if (end > i) {
        const italicText = text.slice(i + 1, end);
        out += `${italicOpen}${italicText}${reset}${baseStyle}`;
        i = end + 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return baseStyle.length > 0 && out.length > baseStyle.length ? `${out}${reset}` : out;
}

// ---------------------------------------------------------------------------
// Pipe table parsing & rendering
// ---------------------------------------------------------------------------

function parseTableRow(rawLine: string): string[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed.includes("|")) return null;

  const cells: string[] = [];
  let current = "";
  let inCode = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.replace(/\t+/g, " ").trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.replace(/\t+/g, " ").trim());

  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells.length > 0 ? cells : null;
}

function parseSeparatorRow(rawLine: string, expectedCols: number): TableAlign[] | null {
  const cells = parseTableRow(rawLine);
  if (cells === null || cells.length !== expectedCols) return null;

  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_SEP_CELL_RE.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function normalizeRowLength(row: string[], numCols: number): string[] {
  if (row.length === numCols) return row;
  if (row.length > numCols) return row.slice(0, numCols);
  return [...row, ...Array<string>(numCols - row.length).fill("")];
}

function alignCell(styled: string, colWidth: number, align: TableAlign): string {
  const pad = Math.max(0, colWidth - visibleWidth(styled));
  if (align === "right") return " ".repeat(pad) + styled;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + styled + " ".repeat(pad - left);
  }
  return styled + " ".repeat(pad);
}

function fitColumnWidths(naturalWidths: number[], maxWidth: number): number[] | null {
  const numCols = naturalWidths.length;
  if (numCols === 0) return null;
  const overhead = 3 * numCols + 1;
  const minWidths = naturalWidths.map((w) => Math.min(w, MIN_TABLE_COL_WIDTH));
  const minTotal = overhead + minWidths.reduce((sum, w) => sum + w, 0);
  if (maxWidth < minTotal) return null;

  const naturalTotal = overhead + naturalWidths.reduce((sum, w) => sum + w, 0);
  if (naturalTotal <= maxWidth) return [...naturalWidths];

  const widths = [...naturalWidths];
  let excess = naturalTotal - maxWidth;
  while (excess > 0) {
    let widestIdx = -1;
    let widestVal = 0;
    for (let c = 0; c < numCols; c += 1) {
      if (widths[c]! > minWidths[c]! && widths[c]! > widestVal) {
        widestIdx = c;
        widestVal = widths[c]!;
      }
    }
    if (widestIdx < 0) break;
    widths[widestIdx] = widths[widestIdx]! - 1;
    excess -= 1;
  }
  return widths;
}

function renderTableBlock(
  headers: string[],
  alignments: TableAlign[],
  rows: string[][],
  maxWidth: number,
  theme: TuiTheme,
): string[] {
  const numCols = headers.length;
  const headerPrefix = extractStylePrefix((s) => theme.bold(theme.sky(s)));
  const styledHeaders = headers.map((h) => renderInlineMarkdown(h, headerPrefix, theme));
  const styledRows = rows.map((row) => row.map((cell) => renderInlineMarkdown(cell, "", theme)));

  const naturalWidths = headers.map((_, c) => {
    let maxW = Math.max(1, visibleWidth(styledHeaders[c]!));
    for (const row of styledRows) {
      const w = visibleWidth(row[c]!);
      if (w > maxW) maxW = w;
    }
    return maxW;
  });

  const colWidths = fitColumnWidths(naturalWidths, maxWidth);
  if (colWidths === null) {
    // Narrow fallback: wrapped key-value lines so no box borders fracture.
    const fallback: string[] = [];
    if (styledRows.length === 0) {
      for (const h of styledHeaders) {
        fallback.push(...wrapAnsiLine(h, maxWidth));
      }
      return fallback;
    }
    const rule = theme.border("─".repeat(Math.min(maxWidth, 12)));
    for (let r = 0; r < styledRows.length; r += 1) {
      if (r > 0) fallback.push(rule);
      const row = styledRows[r]!;
      for (let c = 0; c < numCols; c += 1) {
        const label = theme.bold(theme.sky(`${headers[c]!}:`));
        fallback.push(...wrapAnsiLine(`${label} ${row[c]!}`, maxWidth));
      }
    }
    return fallback;
  }

  const borderBar = theme.border("│");
  const drawBorder = (left: string, mid: string, right: string): string =>
    theme.border(`${left}${colWidths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`);

  const drawRow = (cells: string[]): string[] => {
    const wrapped = cells.map((cell, c) => wrapAnsiLine(cell, colWidths[c]!));
    const height = Math.max(1, ...wrapped.map((lines) => lines.length));
    const out: string[] = [];
    for (let lineIdx = 0; lineIdx < height; lineIdx += 1) {
      const parts = wrapped.map((cellLines, c) =>
        ` ${alignCell(cellLines[lineIdx] ?? "", colWidths[c]!, alignments[c]!)} `,
      );
      out.push(`${borderBar}${parts.join(borderBar)}${borderBar}`);
    }
    return out;
  };

  const out: string[] = [];
  out.push(drawBorder("┌", "┬", "┐"));
  out.push(...drawRow(styledHeaders));
  if (styledRows.length > 0) {
    out.push(drawBorder("├", "┼", "┤"));
    for (const row of styledRows) {
      out.push(...drawRow(row));
    }
  }
  out.push(drawBorder("└", "┴", "┘"));
  return out;
}

// ---------------------------------------------------------------------------
// Block Markdown renderer
// ---------------------------------------------------------------------------

/**
 * Renders Markdown (headings, bold, italic, inline code, blockquotes, bullet
 * and ordered lists, framed fenced code blocks, and Unicode pipe tables) into
 * ANSI-styled lines fitted to `width`. Untrusted escapes are always stripped.
 */
export function renderMarkdownLines(
  markdown: string,
  width: number,
  theme: TuiTheme = createTheme(),
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const sanitized = stripTerminalEscapes(markdown).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = sanitized.split("\n");
  const out: string[] = [];
  const headingStyle = extractStylePrefix(theme.bold);
  const mutedStyle = extractStylePrefix(theme.muted);

  let inFence = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const fenceMatch = /^```(.*)$/.exec(rawLine.trimStart());
    if (fenceMatch !== null) {
      if (!inFence) {
        inFence = true;
        const lang = fenceMatch[1]!.replace(/\t+/g, " ").trim();
        const headerRule =
          lang.length > 0
            ? `╭─ ${lang} ${"─".repeat(Math.max(0, Math.min(safeWidth, 40) - stringDisplayWidth(lang) - 4))}`
            : `╭${"─".repeat(Math.max(1, Math.min(safeWidth, 24) - 1))}`;
        out.push(theme.border(truncateAnsi(headerRule.trimEnd(), safeWidth)));
      } else {
        inFence = false;
        const footerRule = `╰${"─".repeat(Math.max(1, Math.min(safeWidth, 24) - 1))}`;
        out.push(theme.border(truncateAnsi(footerRule, safeWidth)));
      }
      continue;
    }

    if (inFence) {
      const codeWidth = Math.max(1, safeWidth - 2);
      const wrapped = wrapAnsiLine(rawLine, codeWidth);
      for (const part of wrapped) {
        out.push(`${theme.border("│")} ${part}`);
      }
      continue;
    }

    if (rawLine.length === 0) {
      out.push("");
      continue;
    }

    // Markdown pipe table: header row followed by alignment separator row.
    if (rawLine.includes("|") && i + 1 < rawLines.length) {
      const headerCells = parseTableRow(rawLine);
      if (headerCells !== null) {
        const alignments = parseSeparatorRow(rawLines[i + 1]!, headerCells.length);
        if (alignments !== null) {
          const tableRows: string[][] = [];
          let j = i + 2;
          while (j < rawLines.length) {
            const candidate = rawLines[j]!;
            if (candidate.trim().length === 0 || !candidate.includes("|")) break;
            if (/^```/.test(candidate.trimStart())) break;
            const parsed = parseTableRow(candidate);
            if (parsed === null) break;
            tableRows.push(normalizeRowLength(parsed, headerCells.length));
            j += 1;
          }
          out.push(...renderTableBlock(headerCells, alignments, tableRows, safeWidth, theme));
          i = j - 1;
          continue;
        }
      }
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(rawLine);
    if (headingMatch !== null) {
      const styled = renderInlineMarkdown(headingMatch[2]!, headingStyle, theme);
      out.push(...wrapAnsiLine(styled, safeWidth));
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(rawLine);
    if (quoteMatch !== null) {
      const body = renderInlineMarkdown(quoteMatch[1]!, mutedStyle, theme);
      const bodyWidth = Math.max(1, safeWidth - 2);
      const wrapped = wrapAnsiLine(body, bodyWidth);
      for (const part of wrapped) {
        out.push(`${theme.border("│")} ${part}`);
      }
      continue;
    }

    const bulletMatch = /^(\s*)[-*]\s+(.*)$/.exec(rawLine);
    if (bulletMatch !== null) {
      const indent = bulletMatch[1]!;
      const body = renderInlineMarkdown(bulletMatch[2]!, "", theme);
      const bodyWidth = Math.max(1, safeWidth - stringDisplayWidth(indent) - 2);
      const wrapped = wrapAnsiLine(body, bodyWidth);
      for (let idx = 0; idx < wrapped.length; idx += 1) {
        const prefix = idx === 0 ? `${indent}${theme.muted("•")} ` : `${indent}  `;
        out.push(prefix + wrapped[idx]!);
      }
      continue;
    }

    const orderedMatch = /^(\s*)(\d+)\.\s+(.*)$/.exec(rawLine);
    if (orderedMatch !== null) {
      const indent = orderedMatch[1]!;
      const num = orderedMatch[2]!;
      const body = renderInlineMarkdown(orderedMatch[3]!, "", theme);
      const markerWidth = num.length + 2;
      const bodyWidth = Math.max(1, safeWidth - stringDisplayWidth(indent) - markerWidth);
      const wrapped = wrapAnsiLine(body, bodyWidth);
      for (let idx = 0; idx < wrapped.length; idx += 1) {
        const prefix =
          idx === 0
            ? `${indent}${theme.muted(`${num}.`)} `
            : `${indent}${" ".repeat(markerWidth)}`;
        out.push(prefix + wrapped[idx]!);
      }
      continue;
    }

    const styled = renderInlineMarkdown(rawLine, "", theme);
    out.push(...wrapAnsiLine(styled, safeWidth));
  }

  return out;
}
