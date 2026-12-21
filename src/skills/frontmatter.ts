// Minimal YAML-subset frontmatter parser for SKILL.md files (spec §5).
// No YAML dependency: only top-level `name` and `description` are extracted,
// every other key and every indented (nested) line is ignored. Values may be
// plain, single- or double-quoted, or `|` / `>` block scalars with optional
// chomping/indent indicators (|-, >-, |+, ...).

export interface FrontmatterResult {
  /** true when the text starts with a `---` line AND a closing `---` line exists. */
  ok: boolean;
  /** top-level `name` (quotes stripped), null when absent/empty */
  name: string | null;
  /** top-level `description` (plain / quoted / block scalar `|` / `>`), null when absent/empty */
  description: string | null;
  /** text after the closing `---`, trimmed; when !ok this is the whole text trimmed */
  body: string;
}

const TOP_LEVEL_KEY_RE = /^([A-Za-z_][\w-]*):\s*(.*)$/;

/** Unquote a plain scalar: 'single' ('' -> ') or "double" (\" -> ", \\\\ -> \\). */
function unquoteValue(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return value;
}

/**
 * Recognise a block scalar opener (`|` or `>` plus optional chomping/indent
 * indicator characters like `-`/`+`/digits). Returns null for anything that is
 * not a block scalar opener (the value is then treated as a plain scalar).
 */
function blockStyle(rawValue: string): "|" | ">" | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;
  const style = trimmed[0];
  if (style !== "|" && style !== ">") return null;
  const rest = trimmed.slice(1).replace(/[-+0-9]/g, "");
  return rest.length === 0 ? style : null;
}

function finalize(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Collect the indented block-scalar lines starting at `startIndex`, strip the
 * common indentation, and join them: `|` keeps line breaks, `>` folds single
 * breaks into spaces and keeps a blank line as `\n`. The result is trimmed.
 */
function readBlockScalar(lines: string[], startIndex: number, style: "|" | ">"): { value: string | null; next: number } {
  const collected: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      collected.push("");
      i++;
      continue;
    }
    if (/^[ \t]/.test(line)) {
      collected.push(line);
      i++;
      continue;
    }
    break;
  }
  let indent = 0;
  const indents = collected
    .filter((line) => line.trim().length > 0)
    .map((line) => (line.match(/^ */) ?? [""])[0]!.length);
  if (indents.length > 0) indent = Math.min(...indents);

  const stripped = collected.map((line) => (line.length === 0 ? "" : line.slice(Math.min(indent, line.length))));
  let value: string;
  if (style === "|") {
    value = stripped.join("\n");
  } else {
    let folded = "";
    for (let j = 0; j < stripped.length; j++) {
      const line = stripped[j] ?? "";
      if (line === "") {
        folded += "\n";
      } else {
        if (j > 0 && (stripped[j - 1] ?? "") !== "") folded += " ";
        folded += line;
      }
    }
    value = folded;
  }
  return { value: finalize(value), next: i };
}

interface FieldSpan {
  key: string;
  /** The value as `parseFrontmatter` reports it (quotes stripped, block scalar folded); null when empty. */
  value: string | null;
  /** Index of the key line inside the frontmatter block. */
  start: number;
  /** Index one past the last line of the value (the key line itself for a plain or quoted scalar). */
  end: number;
}

/** Every top-level key of the block in file order, with the lines its value occupies. */
function walkFields(blockLines: string[]): FieldSpan[] {
  const fields: FieldSpan[] = [];
  let i = 0;
  while (i < blockLines.length) {
    const line = blockLines[i] ?? "";
    const match = TOP_LEVEL_KEY_RE.exec(line);
    if (match === null) {
      i++;
      continue;
    }
    const key = match[1] ?? "";
    const rawValue = match[2] ?? "";
    const style = blockStyle(rawValue);
    if (style !== null) {
      const block = readBlockScalar(blockLines, i + 1, style);
      fields.push({ key, value: block.value, start: i, end: block.next });
      i = block.next;
      continue;
    }
    fields.push({ key, value: finalize(unquoteValue(rawValue)), start: i, end: i + 1 });
    i++;
  }
  return fields;
}

function parseFields(blockLines: string[]): { name: string | null; description: string | null } {
  let name: string | null = null;
  let description: string | null = null;
  for (const field of walkFields(blockLines)) {
    if (field.key === "name") name = field.value;
    else if (field.key === "description") description = field.value;
  }
  return { name, description };
}

function frontmatterBlock(text: string): { stripped: string; lines: string[]; closeIndex: number } | null {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = stripped.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "---") return { stripped, lines, closeIndex: i };
  }
  return null;
}

export function parseFrontmatter(text: string): FrontmatterResult {
  const notOk = (body: string): FrontmatterResult => ({ ok: false, name: null, description: null, body });
  const block = frontmatterBlock(text);
  if (block === null) return notOk((text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim());

  const fields = parseFields(block.lines.slice(1, block.closeIndex));
  const body = block.lines
    .slice(block.closeIndex + 1)
    .join("\n")
    .trim();
  return { ok: true, name: fields.name, description: fields.description, body };
}

/**
 * `text` with the value of its top-level `description` key replaced by
 * `replacement`, serialised as a single-quoted scalar on one line (`'` becomes
 * `''`) in place of the old value's lines — a one-line plain or quoted scalar
 * or a whole `|` / `>` block. Every other byte of the text (the other keys,
 * their indentation, every line ending, the body) is kept exactly. Returns
 * null when the text has no closed frontmatter or no top-level `description`
 * key; as in `parseFrontmatter`, the LAST `description` key is the one that counts.
 */
export function replaceFrontmatterDescription(text: string, replacement: string): string | null {
  const block = frontmatterBlock(text);
  if (block === null) return null;
  const description = walkFields(block.lines.slice(1, block.closeIndex)).filter((field) => field.key === "description");
  const field = description.length > 0 ? description[description.length - 1] : undefined;
  if (field === undefined) return null;
  const { stripped, lines } = block;
  // Byte offset of every line start, so the splice keeps each line's own ending (LF or CRLF).
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + (stripped.startsWith("\r\n", offset + line.length) ? 2 : 1);
  }
  const first = 1 + field.start;
  const last = 1 + field.end;
  const lastLine = last - 1;
  // The ending that followed the last replaced line; the closing fence keeps its own.
  const ending = stripped.slice(starts[lastLine]! + (lines[lastLine]?.length ?? 0), starts[last]);
  const quoted = `description: '${replacement.replace(/'/g, "''")}'`;
  const bom = text.charCodeAt(0) === 0xfeff ? "\uFEFF" : "";
  return `${bom}${stripped.slice(0, starts[first])}${quoted}${ending}${stripped.slice(starts[last])}`;
}

/**
 * Top-level keys of the frontmatter block in file order (`[]` when the text
 * has no closed frontmatter). Lets doctor flag hub-written skills that carry
 * more than `name` + `description` without a YAML dependency.
 */
export function listFrontmatterKeys(text: string): string[] {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = stripped.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") return [];
  const keys: string[] = [];
  let closed = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "---") {
      closed = true;
      break;
    }
    const match = TOP_LEVEL_KEY_RE.exec(line);
    if (match !== null) keys.push(match[1]!);
  }
  return closed ? keys : [];
}
