// Full-text search over tasks and chat history (chat-ops spec §8). Two
// strategies behind one function: FTS5 (`messages_fts` / `tasks_fts`, bm25
// ranking, snippet() excerpts) when the indexes exist, and a plain scan of the
// content tables otherwise (a SQLite build without FTS5, or an index whose
// query fails). The scan is a case-insensitive substring match (`LIKE`), so it
// returns the FTS5 rows and may add rows where a word sits inside a longer
// word; its order is newest first instead of bm25. The `facts` kind is a plain
// scan over the memory files (memory-facts II spec §4.3), no table.

import { existsSync, readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { AppConfig } from "./config";
import { ftsIndexAvailable } from "./db";
import { memoryEntryLines, memoryFilePath, projectMemoryPath, stripHtmlComments } from "./memory";

export type SearchKind = "tasks" | "messages" | "facts";
/** The kinds served by the database (FTS5 or the LIKE scan); `facts` reads files instead. */
export type DbSearchKind = Exclude<SearchKind, "facts">;

/** The FTS5 table serving each kind (src/db.ts). */
const FTS_TABLE_OF: Record<DbSearchKind, "tasks_fts" | "messages_fts"> = { tasks: "tasks_fts", messages: "messages_fts" };

export interface SearchInput {
  /** Raw user query; sanitised internally. */
  query: string;
  /** Max hits returned; default 20, clamped to 1..100. */
  limit?: number;
  /** Kinds to search; default: `DEFAULT_SEARCH_KINDS` (tasks + messages). Invalid names are ignored; none left → [] (no error). `facts` needs `deps.facts`. */
  kinds?: SearchKind[];
  /** Unix seconds; only hits with createdAt >= since. */
  since?: number;
}

export type SearchHit =
  | { kind: "tasks"; id: string; createdAt: number; score: number; excerpt: string; status: string; title: string }
  | { kind: "messages"; id: number; createdAt: number; score: number; excerpt: string; role: string; source: string; taskId: string | null }
  | { kind: "facts"; id: string; title: string; excerpt: string };

/** One facts entry: an entry line of user.md, memory.md or projects/<slug>/memory.md. */
export interface FactDocument {
  /** `user#<n>` | `memory#<n>` | `project/<slug>#<n>` — <n> is the 1-based position of the entry line among the file's entry lines. */
  id: string;
  /** `user.md` | `memory.md` | `project <slug> facts`. */
  title: string;
  /** The entry line as memoryEntryLines returns it (one line, not trimmed). */
  text: string;
}

export interface SearchDeps {
  /** FTS5 availability per database kind; default: the kind's FTS table exists (`ftsIndexAvailable`). Tests force the LIKE strategy with `() => false`. Never consulted for `facts`. */
  fts5?: (kind: DbSearchKind) => boolean;
  /** The documents of the `facts` kind (`loadFactDocuments`); absent → a `facts` search returns no hits. */
  facts?: FactDocument[];
}

/** Thrown by searchHub for a query with no usable tokens. */
export class SearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchError";
  }
}

/** Every search kind, in this order. */
export const SEARCH_KINDS: readonly SearchKind[] = ["tasks", "messages", "facts"];
/** The kinds of a search without a kind flag — unchanged: the default search never reads the memory files. */
export const DEFAULT_SEARCH_KINDS: readonly SearchKind[] = ["tasks", "messages"];
/** The database kinds, in ranking order. */
const DB_KINDS: readonly DbSearchKind[] = ["tasks", "messages"];
type DbSearchHit = Extract<SearchHit, { kind: DbSearchKind }>;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/** Longest excerpt / title in a formatted hit line. */
export const SEARCH_EXCERPT_CHARS = 160;
export const SEARCH_TITLE_CHARS = 80;

/** LIKE strategy excerpt: characters kept before the match and the window length. */
const EXCERPT_CONTEXT_CHARS = 40;
const EXCERPT_WINDOW_CHARS = 120;
/** FTS5 `snippet()` tokens per excerpt. */
const SNIPPET_TOKENS = 12;
const MATCH_OPEN = "«";
const MATCH_CLOSE = "»";
const ELLIPSIS = "…";

/** The limit rule shared by searchHub and searchFacts: default 20, clamped to 1..100, non-finite → 20. */
function clampLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(raw)));
}

/** A token must carry at least one letter, digit or underscore: FTS5's tokenizer drops everything else, so such a token could never match. */
function hasWordChar(token: string): boolean {
  return /[\p{L}\p{N}_]/u.test(token);
}

/** True for a word character (letter, digit, underscore); `undefined` (past either end of the string) is not one. */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && hasWordChar(char);
}

function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Raw query → the tokens that are searched: split on whitespace, double
 * quotes stripped, tokens without a letter/digit/underscore dropped.
 */
export function searchTokens(query: string): string[] {
  return query
    .split(/\s+/)
    .map((raw) => raw.replace(/"/g, ""))
    .filter((token) => token.length > 0 && hasWordChar(token));
}

/**
 * Raw query → the FTS5 MATCH expression: every token wrapped in double quotes
 * and searched as a word prefix, joined with " AND ". Example: `geo "bloc` →
 * `"geo"* AND "bloc"*` (finds "geo-blocked"); `""` when nothing is left.
 */
export function sanitizeSearchQuery(query: string): string {
  return searchTokens(query)
    .map((token) => `"${token}"*`)
    .join(" AND ");
}

// ---------------------------------------------------------------------------
// FTS5 strategy
// ---------------------------------------------------------------------------

interface TaskFtsRow {
  id: string;
  createdAt: number;
  score: number;
  excerpt: string | null;
  status: string;
  title: string;
}

interface MessageFtsRow {
  id: number;
  createdAt: number;
  score: number;
  excerpt: string | null;
  role: string;
  source: string;
  taskId: string | null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  // Never end between the two halves of a surrogate pair (emoji): drop the lone high surrogate.
  const code = head.charCodeAt(head.length - 1);
  return `${code >= 0xd800 && code <= 0xdbff ? head.slice(0, -1) : head}${ELLIPSIS}`;
}

function ftsExcerpt(snippet: string | null): string {
  return cut(oneLine(snippet ?? ""), SEARCH_EXCERPT_CHARS);
}

/** FTS5 hits of one kind, best match first; throws when the index cannot be queried (searchHub then scans the content table). */
function ftsHits(db: Database, kind: DbSearchKind, match: string, since: number | undefined, limit: number): DbSearchHit[] {
  const alias = kind === "tasks" ? "t" : "m";
  const sinceClause = since === undefined ? "" : ` AND ${alias}.created_at >= ?`;
  const params: (string | number)[] = since === undefined ? [match, limit] : [match, since, limit];
  if (kind === "tasks") {
    const rows = db
      .query<TaskFtsRow, (string | number)[]>(`
        SELECT t.id AS id, t.created_at AS createdAt, bm25(tasks_fts) AS score,
               snippet(tasks_fts, -1, '${MATCH_OPEN}', '${MATCH_CLOSE}', '${ELLIPSIS}', ${SNIPPET_TOKENS}) AS excerpt,
               t.status AS status, t.title AS title
        FROM tasks_fts JOIN tasks t ON t.rowid = tasks_fts.rowid
        WHERE tasks_fts MATCH ?${sinceClause}
        ORDER BY bm25(tasks_fts), t.created_at DESC, t.id DESC LIMIT ?`)
      .all(...params);
    return rows.map((row) => ({
      kind: "tasks",
      id: row.id,
      createdAt: row.createdAt,
      score: row.score,
      excerpt: ftsExcerpt(row.excerpt),
      status: row.status,
      title: row.title,
    }));
  }
  const rows = db
    .query<MessageFtsRow, (string | number)[]>(`
      SELECT m.id AS id, m.created_at AS createdAt, bm25(messages_fts) AS score,
             snippet(messages_fts, -1, '${MATCH_OPEN}', '${MATCH_CLOSE}', '${ELLIPSIS}', ${SNIPPET_TOKENS}) AS excerpt,
             m.role AS role, m.source AS source, m.task_id AS taskId
      FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
      WHERE messages_fts MATCH ?${sinceClause}
      ORDER BY bm25(messages_fts), m.created_at DESC, m.id DESC LIMIT ?`)
    .all(...params);
  return rows.map((row) => ({
    kind: "messages",
    id: row.id,
    createdAt: row.createdAt,
    score: row.score,
    excerpt: ftsExcerpt(row.excerpt),
    role: row.role,
    source: row.source,
    taskId: row.taskId,
  }));
}

// ---------------------------------------------------------------------------
// LIKE strategy (no FTS5 in this SQLite build, or an index that failed)
// ---------------------------------------------------------------------------

interface TaskScanRow {
  id: string;
  createdAt: number;
  status: string;
  title: string;
  body: string;
  result_summary: string | null;
  error_text: string | null;
}

interface MessageScanRow {
  id: number;
  createdAt: number;
  role: string;
  source: string;
  taskId: string | null;
  content: string;
}

/** Window around the first match, the match in «…», cut on whitespace with a leading/trailing ellipsis. */
function scanExcerpt(text: string, tokens: string[]): string {
  const flat = oneLine(text);
  if (flat.length === 0) return "";
  let index = -1;
  let length = 0;
  for (const token of tokens) {
    const found = new RegExp(escapeRegExp(token), "i").exec(flat);
    if (found !== null && (index === -1 || found.index < index)) {
      index = found.index;
      length = found[0].length;
    }
  }
  if (index === -1) return cut(flat, SEARCH_EXCERPT_CHARS);
  // Mark the whole word(s) the token sits in, like the FTS5 snippet does ("geo-bloc" → «geo-blocked»).
  let wordStart = index;
  while (wordStart > 0 && isWordChar(flat[wordStart - 1])) wordStart -= 1;
  let wordEnd = index + length;
  while (wordEnd < flat.length && isWordChar(flat[wordEnd])) wordEnd += 1;
  let start = Math.max(0, index - EXCERPT_CONTEXT_CHARS);
  if (start > 0) {
    // Start at a word boundary so the line never opens mid-word.
    const space = flat.indexOf(" ", start);
    if (space !== -1 && space < index) start = space + 1;
  }
  let end = Math.min(flat.length, start + EXCERPT_WINDOW_CHARS);
  if (end < flat.length) {
    const space = flat.lastIndexOf(" ", end);
    if (space > wordEnd) end = space;
  }
  // The window may land inside a surrogate pair (emoji): never open on a low half or close on a high one.
  const startCode = flat.charCodeAt(start);
  if (startCode >= 0xdc00 && startCode <= 0xdfff) start += 1;
  const endCode = flat.charCodeAt(end - 1);
  if (endCode >= 0xd800 && endCode <= 0xdbff) end -= 1;
  const before = start > 0 ? ELLIPSIS : "";
  const after = end < flat.length ? ELLIPSIS : "";
  return cut(`${before}${flat.slice(start, wordStart)}${MATCH_OPEN}${flat.slice(wordStart, wordEnd)}${MATCH_CLOSE}${flat.slice(wordEnd, end)}${after}`, SEARCH_EXCERPT_CHARS);
}

/** Newest-first scan of the content table, every token (case-insensitive, any script) present; stops at `limit` hits. A missing content table yields no hits. */
function scanHits(db: Database, kind: DbSearchKind, tokens: string[], since: number | undefined, limit: number): DbSearchHit[] {
  const sinceClause = since === undefined ? "" : " WHERE created_at >= ?";
  const params: number[] = since === undefined ? [] : [since];
  const hits: DbSearchHit[] = [];
  try {
    if (kind === "tasks") {
      const rows = db
        .query<TaskScanRow, number[]>(
          `SELECT id, created_at AS createdAt, status, title, body, result_summary, error_text FROM tasks${sinceClause} ORDER BY created_at DESC, id DESC`,
        )
        .iterate(...params);
      for (const row of rows) {
        const text = [row.title, row.body, row.result_summary ?? "", row.error_text ?? ""].join("\n");
        const flat = text.toLowerCase();
        if (!tokens.every((token) => flat.includes(token))) continue;
        hits.push({ kind: "tasks", id: row.id, createdAt: row.createdAt, score: 0, excerpt: scanExcerpt(text, tokens), status: row.status, title: row.title });
        if (hits.length >= limit) break;
      }
      return hits;
    }
    const rows = db
      .query<MessageScanRow, number[]>(`SELECT id, created_at AS createdAt, role, source, task_id AS taskId, content FROM messages${sinceClause} ORDER BY created_at DESC, id DESC`)
      .iterate(...params);
    for (const row of rows) {
      const flat = row.content.toLowerCase();
      if (!tokens.every((token) => flat.includes(token))) continue;
      hits.push({ kind: "messages", id: row.id, createdAt: row.createdAt, score: 0, excerpt: scanExcerpt(row.content, tokens), role: row.role, source: row.source, taskId: row.taskId });
      if (hits.length >= limit) break;
    }
  } catch {
    return hits;
  }
  return hits;
}

// ---------------------------------------------------------------------------
// facts kind: a plain scan over the memory files (memory-facts II spec §4.3)
// ---------------------------------------------------------------------------

/**
 * Every facts document of a hub home, in file order: user.md, memory.md, then
 * every configured project's facts file in `config.projects` order. A missing
 * or unreadable file contributes nothing; NEVER throws. Entries come from the
 * WHOLE file (`memoryEntryLines(stripHtmlComments(raw))`), not from the
 * prompt-clamped text of loadMemoryFiles / loadProjectMemory: an over-limit
 * file stays searchable end to end.
 */
export function loadFactDocuments(homeDir: string, config: AppConfig): FactDocument[] {
  const documents: FactDocument[] = [];
  const add = (prefix: string, title: string, path: string): void => {
    const lines = entryLinesOf(path);
    for (let index = 0; index < lines.length; index += 1) {
      documents.push({ id: `${prefix}#${index + 1}`, title, text: lines[index]! });
    }
  };
  add("user", "user.md", memoryFilePath(homeDir, "user"));
  add("memory", "memory.md", memoryFilePath(homeDir, "memory"));
  for (const project of config.projects) {
    add(`project/${project.slug}`, `project ${project.slug} facts`, projectMemoryPath(homeDir, project.slug));
  }
  return documents;
}

/** Entry lines of one memory file; [] when the file is missing or unreadable (never throws). */
function entryLinesOf(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    return memoryEntryLines(stripHtmlComments(readFileSync(path, "utf8")));
  } catch {
    return [];
  }
}

/**
 * Excerpt of a facts hit: the one-lined entry with every whole word holding a
 * query token wrapped in «…», clamped to SEARCH_EXCERPT_CHARS. The `giu`
 * regex runs on the ORIGINAL text — toLowerCase can change the string length
 * (`İ` → 2 chars) and shift indices, so it is only used for the substring
 * check, never for the highlight.
 */
function factExcerpt(flat: string, tokens: string[]): string {
  const ranges: { start: number; end: number }[] = [];
  for (const token of tokens) {
    for (const match of flat.matchAll(new RegExp(escapeRegExp(token), "giu"))) {
      // Expand the match to the whole word the token sits in, as scanExcerpt marks it.
      let start = match.index;
      let end = match.index + match[0].length;
      while (start > 0 && isWordChar(flat[start - 1])) start -= 1;
      while (end < flat.length && isWordChar(flat[end])) end += 1;
      ranges.push({ start, end });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      continue;
    }
    merged.push({ start: range.start, end: range.end });
  }
  let excerpt = "";
  let cursor = 0;
  for (const range of merged) {
    excerpt += `${flat.slice(cursor, range.start)}${MATCH_OPEN}${flat.slice(range.start, range.end)}${MATCH_CLOSE}`;
    cursor = range.end;
  }
  excerpt += flat.slice(cursor);
  return cut(excerpt, SEARCH_EXCERPT_CHARS);
}

/**
 * Facts hits, best first: matched token count descending, then document order
 * (a stable, total order). A document matches when EVERY token is present as
 * a substring of the lower-cased one-lined entry (spec §4.3, like the LIKE
 * scan), so a hit has matched === new Set(tokens).size — which subsumes
 * matched === 0. Facts carry no timestamp: `since` does not apply.
 */
function factsHits(documents: FactDocument[], tokens: string[], limit: number): SearchHit[] {
  const candidates: { hit: SearchHit; matched: number; order: number }[] = [];
  const wanted = new Set(tokens).size;
  for (let order = 0; order < documents.length; order += 1) {
    const doc = documents[order]!;
    const flat = oneLine(doc.text);
    const lower = flat.toLowerCase();
    const matched = new Set(tokens.filter((token) => lower.includes(token))).size;
    if (matched !== wanted) continue;
    candidates.push({ hit: { kind: "facts", id: doc.id, title: doc.title, excerpt: factExcerpt(flat, tokens) }, matched, order });
  }
  candidates.sort((a, b) => b.matched - a.matched || a.order - b.order);
  return candidates.slice(0, limit).map((candidate) => candidate.hit);
}

/**
 * The `facts` kind on its own, no database: the same hits `searchHub` returns
 * for `{ kinds: ["facts"] }`. Throws SearchError for a query without a usable
 * token.
 */
export function searchFacts(documents: FactDocument[], input: { query: string; limit?: number }): SearchHit[] {
  const tokens = searchTokens(input.query);
  if (tokens.length === 0) throw new SearchError("search: empty query");
  return factsHits(documents, tokens.map((token) => token.toLowerCase()), clampLimit(input.limit));
}

// ---------------------------------------------------------------------------
// searchHub
// ---------------------------------------------------------------------------

/** Best first: bm25 (negative, lower = better), ties newest first, then tasks before messages (stable within a kind). Facts hits never pass through here (no score, no timestamp). */
function rankHits(a: DbSearchHit, b: DbSearchHit): number {
  return a.score - b.score || b.createdAt - a.createdAt || (a.kind === b.kind ? 0 : a.kind === "tasks" ? -1 : 1);
}

/**
 * Runs the search over tasks, chat history and (with `deps.facts`) the memory
 * files; throws SearchError when the query has no usable token. Never throws
 * for a database without FTS5 or for an index that cannot be queried: the
 * LIKE strategy reads the content tables only, and the facts scan reads files
 * only. The database hits keep their bm25/newest ranking; the facts hits have
 * no timestamp and no bm25 score, so they follow the database hits in their
 * own order (matched tokens first, then file order).
 */
export function searchHub(db: Database, input: SearchInput, deps: SearchDeps = {}): SearchHit[] {
  const tokens = searchTokens(input.query);
  if (tokens.length === 0) throw new SearchError("search: empty query");
  const limit = clampLimit(input.limit);
  const requested =
    input.kinds === undefined
      ? DEFAULT_SEARCH_KINDS
      : ([...new Set(input.kinds.filter((kind) => (SEARCH_KINDS as readonly string[]).includes(kind)))] as SearchKind[]);
  if (requested.length === 0) return [];
  const folded = tokens.map((token) => token.toLowerCase());
  const scan = (kind: DbSearchKind): DbSearchHit[] => scanHits(db, kind, folded, input.since, limit);
  const dbHits: DbSearchHit[] = [];
  for (const kind of DB_KINDS) {
    if (!requested.includes(kind)) continue;
    const useFts = (deps.fts5 ?? ((candidate: DbSearchKind) => ftsIndexAvailable(db, FTS_TABLE_OF[candidate])))(kind);
    if (!useFts) {
      dbHits.push(...scan(kind));
      continue;
    }
    try {
      dbHits.push(...ftsHits(db, kind, sanitizeSearchQuery(input.query), input.since, limit));
    } catch {
      // A failing index (missing shadow table, malformed page) must not hide
      // the content tables: the same query runs as a scan.
      dbHits.push(...scan(kind));
    }
  }
  const hits: SearchHit[] = dbHits.sort(rankHits);
  if (requested.includes("facts")) hits.push(...factsHits(deps.facts ?? [], folded, limit));
  return hits.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Local calendar date `YYYY-MM-DD` of a unix timestamp in seconds. */
function localDate(seconds: number): string {
  const date = new Date(seconds * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * One line per hit (single line, newlines collapsed):
 * tasks → `<date>  task  <id>  <status>  <title ≤ 80>  ·  <excerpt>`;
 * messages → `<date>  chat  <role>[ <source>][ (<task id>)]  ·  <excerpt>` (omits duplicate source when `role === source`);
 * facts → `facts  <id>  <title ≤ 80>  ·  <excerpt>` (no date, no score).
 */
export function formatSearchHit(hit: SearchHit): string {
  const excerpt = cut(oneLine(hit.excerpt), SEARCH_EXCERPT_CHARS);
  if (hit.kind === "tasks") {
    return `${localDate(hit.createdAt)}  task  ${hit.id}  ${hit.status}  ${cut(oneLine(hit.title), SEARCH_TITLE_CHARS)}  ·  ${excerpt}`;
  }
  if (hit.kind === "facts") {
    return `facts  ${hit.id}  ${cut(oneLine(hit.title), SEARCH_TITLE_CHARS)}  ·  ${excerpt}`;
  }
  const task = hit.taskId === null ? "" : ` (${hit.taskId})`;
  const actor = hit.role === hit.source ? hit.role : `${hit.role} ${hit.source}`;
  return `${localDate(hit.createdAt)}  chat  ${actor}${task}  ·  ${excerpt}`;
}
