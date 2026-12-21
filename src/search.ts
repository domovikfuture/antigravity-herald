// Full-text search over tasks and chat history (chat-ops spec §8). Two
// strategies behind one function: FTS5 (`messages_fts` / `tasks_fts`, bm25
// ranking, snippet() excerpts) when the indexes exist, and a plain scan of the
// content tables otherwise (a SQLite build without FTS5, or an index whose
// query fails). The scan is a case-insensitive substring match (`LIKE`), so it
// returns the FTS5 rows and may add rows where a word sits inside a longer
// word; its order is newest first instead of bm25.

import type { Database } from "bun:sqlite";
import { ftsIndexAvailable } from "./db";

export type SearchKind = "tasks" | "messages";

/** The FTS5 table serving each kind (src/db.ts). */
const FTS_TABLE_OF: Record<SearchKind, "tasks_fts" | "messages_fts"> = { tasks: "tasks_fts", messages: "messages_fts" };

export interface SearchInput {
  /** Raw user query; sanitised internally. */
  query: string;
  /** Max hits returned; default 20, clamped to 1..100. */
  limit?: number;
  /** Kinds to search; default: both. Invalid names are ignored; none left → [] (no error). */
  kinds?: SearchKind[];
  /** Unix seconds; only hits with createdAt >= since. */
  since?: number;
}

export type SearchHit =
  | { kind: "tasks"; id: string; createdAt: number; score: number; excerpt: string; status: string; title: string }
  | { kind: "messages"; id: number; createdAt: number; score: number; excerpt: string; role: string; source: string; taskId: string | null };

export interface SearchDeps {
  /** FTS5 availability per kind; default: the kind's FTS table exists (`ftsIndexAvailable`). Tests force the LIKE strategy with `() => false`. */
  fts5?: (kind: SearchKind) => boolean;
}

/** Thrown by searchHub for a query with no usable tokens. */
export class SearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchError";
  }
}

const SEARCH_KINDS: readonly SearchKind[] = ["tasks", "messages"];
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

/** A token must carry at least one letter, digit or underscore: FTS5's tokenizer drops everything else, so such a token could never match. */
function hasWordChar(token: string): boolean {
  return /[\p{L}\p{N}_]/u.test(token);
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
function ftsHits(db: Database, kind: SearchKind, match: string, since: number | undefined, limit: number): SearchHit[] {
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
    const found = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").exec(flat);
    if (found !== null && (index === -1 || found.index < index)) {
      index = found.index;
      length = found[0].length;
    }
  }
  if (index === -1) return cut(flat, SEARCH_EXCERPT_CHARS);
  // Mark the whole word(s) the token sits in, like the FTS5 snippet does ("geo-bloc" → «geo-blocked»).
  const isWordChar = (char: string | undefined): boolean => char !== undefined && hasWordChar(char);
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
function scanHits(db: Database, kind: SearchKind, tokens: string[], since: number | undefined, limit: number): SearchHit[] {
  const sinceClause = since === undefined ? "" : " WHERE created_at >= ?";
  const params: number[] = since === undefined ? [] : [since];
  const hits: SearchHit[] = [];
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
// searchHub
// ---------------------------------------------------------------------------

/** Best first: bm25 (negative, lower = better), ties newest first, then tasks before messages (stable within a kind). */
function rankHits(a: SearchHit, b: SearchHit): number {
  return a.score - b.score || b.createdAt - a.createdAt || (a.kind === b.kind ? 0 : a.kind === "tasks" ? -1 : 1);
}

/**
 * Runs the search over tasks and chat history; throws SearchError when the
 * query has no usable token. Never throws for a database without FTS5 or
 * for an index that cannot be queried: the LIKE strategy reads the content
 * tables only.
 */
export function searchHub(db: Database, input: SearchInput, deps: SearchDeps = {}): SearchHit[] {
  const tokens = searchTokens(input.query);
  if (tokens.length === 0) throw new SearchError("search: empty query");
  const rawLimit = input.limit ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(rawLimit))) : DEFAULT_LIMIT;
  const requested =
    input.kinds === undefined
      ? SEARCH_KINDS
      : ([...new Set(input.kinds.filter((kind) => (SEARCH_KINDS as readonly string[]).includes(kind)))] as SearchKind[]);
  if (requested.length === 0) return [];
  const hits: SearchHit[] = [];
  const folded = tokens.map((token) => token.toLowerCase());
  const scan = (kind: SearchKind): SearchHit[] => scanHits(db, kind, folded, input.since, limit);
  for (const kind of SEARCH_KINDS) {
    if (!requested.includes(kind)) continue;
    const useFts = (deps.fts5 ?? ((candidate: SearchKind) => ftsIndexAvailable(db, FTS_TABLE_OF[candidate])))(kind);
    if (!useFts) {
      hits.push(...scan(kind));
      continue;
    }
    try {
      hits.push(...ftsHits(db, kind, sanitizeSearchQuery(input.query), input.since, limit));
    } catch {
      // A failing index (missing shadow table, malformed page) must not hide
      // the content tables: the same query runs as a scan.
      hits.push(...scan(kind));
    }
  }
  return hits.sort(rankHits).slice(0, limit);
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
 * messages → `<date>  chat  <role> <source>[ (<task id>)]  ·  <excerpt>`.
 */
export function formatSearchHit(hit: SearchHit): string {
  const excerpt = cut(oneLine(hit.excerpt), SEARCH_EXCERPT_CHARS);
  if (hit.kind === "tasks") {
    return `${localDate(hit.createdAt)}  task  ${hit.id}  ${hit.status}  ${cut(oneLine(hit.title), SEARCH_TITLE_CHARS)}  ·  ${excerpt}`;
  }
  const task = hit.taskId === null ? "" : ` (${hit.taskId})`;
  return `${localDate(hit.createdAt)}  chat  ${hit.role} ${hit.source}${task}  ·  ${excerpt}`;
}
