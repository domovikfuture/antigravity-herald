import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { appendMessage, createTask } from "../src/kanban/state";
import {
  SEARCH_EXCERPT_CHARS,
  SEARCH_TITLE_CHARS,
  SearchError,
  formatSearchHit,
  sanitizeSearchQuery,
  searchHub,
  searchTokens,
  type SearchHit,
  type SearchKind,
} from "../src/search";

const tempDirs: string[] = [];
let active: Database | null = null;
afterEach(() => {
  active?.close();
  active = null;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  db: Database;
  geoTask: string;
  cronTask: string;
  rusTask: string;
}

/**
 * Three tasks and four messages mixing Latin and Cyrillic text; `created_at`
 * values are hand-picked so `since` and "newest first" are observable.
 */
function fixture(path = ":memory:", options: { fts5?: boolean } = {}): Fixture {
  const db = openDatabase(path, options);
  active = db;
  const geo = createTask(
    db,
    { title: "Geo-block probe", body: "the agy judge is geo-blocked today: FAILED_PRECONDITION, geo again", projectSlug: "demo", workflow: "single-pass" },
    1000,
  );
  const cron = createTask(
    db,
    { title: "Cron from chat", body: "hot reload of cron jobs for cron", projectSlug: "demo", workflow: "single-pass" },
    2000,
  );
  const rus = createTask(db, { title: "Проверка крона", body: "", projectSlug: "demo", workflow: "single-pass" }, 3000);
  db.exec(`UPDATE tasks SET status = 'done' WHERE id = '${geo.id}'`);
  db.exec(`UPDATE tasks SET status = 'in_progress' WHERE id = '${cron.id}'`);
  appendMessage(db, { role: "assistant", source: "cli", content: "The judge was geo-blocked again this morning", taskId: geo.id }, 1500);
  appendMessage(db, { role: "user", source: "telegram", content: "Геоблок судьи: FAILED_PRECONDITION" }, 1600);
  appendMessage(db, { role: "user", source: "cli", content: "проверка крона из чата" }, 1700);
  appendMessage(db, { role: "user", source: "cli", content: "nothing relevant here" }, 1700);
  return { db, geoTask: geo.id, cronTask: cron.id, rusTask: rus.id };
}

const LIKE = { fts5: () => false };
const ids = (hits: SearchHit[]): string[] => hits.map((hit) => `${hit.kind}:${hit.id}`);
const both = (...ids: string[]): string[] => [...ids].sort();
/** The database hits of a result: this file's fixtures have no facts hits, so every hit carries score/createdAt. */
type DbHit = Exclude<SearchHit, { kind: "facts" }>;
const dbHits = (hits: SearchHit[]): DbHit[] => hits.filter((hit): hit is DbHit => hit.kind !== "facts");

describe("query sanitising", () => {
  test("tokens: whitespace split, quotes stripped, nothing left without a letter/digit/underscore", () => {
    expect(searchTokens('geo "bloc')).toEqual(["geo", "bloc"]);
    expect(searchTokens("  a   b ")).toEqual(["a", "b"]);
    expect(searchTokens('"" --- …')).toEqual([]);
    expect(searchTokens('"FAILED_PRECONDITION"')).toEqual(["FAILED_PRECONDITION"]);
    expect(searchTokens("c++ v2")).toEqual(["c++", "v2"]);
  });

  test("every token is a quoted word-prefix phrase joined with AND", () => {
    expect(sanitizeSearchQuery('geo "bloc')).toBe('"geo"* AND "bloc"*');
    expect(sanitizeSearchQuery("  a   b ")).toBe('"a"* AND "b"*');
    expect(sanitizeSearchQuery('"" --- …')).toBe("");
    expect(sanitizeSearchQuery('"FAILED_PRECONDITION"')).toBe('"FAILED_PRECONDITION"*');
  });
});

describe("searchHub — FTS5 strategy", () => {
  test("an empty query (no usable token) throws SearchError", () => {
    const { db } = fixture();
    for (const query of ["", "   ", '""', "---", '"…"']) {
      expect(() => searchHub(db, { query })).toThrow(SearchError);
      expect(() => searchHub(db, { query })).toThrow("search: empty query");
      expect(() => searchHub(db, { query }, LIKE)).toThrow(SearchError);
    }
  });

  test("a Latin query finds tasks and messages, with the hit shapes of both kinds", () => {
    const { db, geoTask } = fixture();
    const hits = searchHub(db, { query: "geo-block" });
    expect([...ids(hits)].sort()).toEqual(both(`messages:1`, `tasks:${geoTask}`));
    const task = hits.find((hit) => hit.kind === "tasks")!;
    expect(task).toMatchObject({ kind: "tasks", id: geoTask, status: "done", title: "Geo-block probe", createdAt: 1000 });
    expect(task.excerpt).toMatch(/«[^»]*geo[^«]*»/i);
    expect(Number.isFinite(task.score)).toBe(true);
    const message = hits.find((hit) => hit.kind === "messages")!;
    expect(message).toMatchObject({ kind: "messages", id: 1, role: "assistant", source: "cli", taskId: geoTask, createdAt: 1500 });
    expect(message.excerpt).toBe("The judge was «geo-blocked» again this morning");
  });

  test("a Cyrillic query matches case-insensitively", () => {
    const { db, rusTask } = fixture();
    for (const query of ["Геоблок", "ГЕОБЛОК", "геоблок"]) {
      expect(ids(searchHub(db, { query }))).toEqual(["messages:2"]);
    }
    expect([...ids(searchHub(db, { query: "КРОНА" }))].sort()).toEqual(both(`tasks:${rusTask}`, "messages:3"));
  });

  test("every token must appear (AND), each as a word prefix", () => {
    const { db, geoTask } = fixture();
    expect([...ids(searchHub(db, { query: "geo judge" }))].sort()).toEqual([`messages:1`, `tasks:${geoTask}`]);
    expect(searchHub(db, { query: "geo nothing" })).toEqual([]);
    expect([...ids(searchHub(db, { query: "судьи failed_pre" }))].sort()).toEqual(["messages:2"]);
  });

  test("kinds narrows the search; unknown kinds are ignored and leave no error", () => {
    const { db, geoTask } = fixture();
    expect(ids(searchHub(db, { query: "geo", kinds: ["tasks"] }))).toEqual([`tasks:${geoTask}`]);
    expect(ids(searchHub(db, { query: "geo", kinds: ["messages"] }))).toEqual(["messages:1"]);
    expect(searchHub(db, { query: "geo", kinds: ["bogus"] as unknown as SearchKind[] })).toEqual([]);
    expect(searchHub(db, { query: "geo", kinds: [] })).toEqual([]);
    expect([...ids(searchHub(db, { query: "geo", kinds: ["tasks", "messages", "tasks"] }))].sort()).toEqual([`messages:1`, `tasks:${geoTask}`]);
  });

  test("since keeps hits from that unix time on", () => {
    const { db, geoTask } = fixture();
    expect([...ids(searchHub(db, { query: "geo" }))].sort()).toEqual([`messages:1`, `tasks:${geoTask}`]);
    expect(ids(searchHub(db, { query: "geo", since: 1200 }))).toEqual(["messages:1"]);
    expect(searchHub(db, { query: "geo", since: 5000 })).toEqual([]);
  });

  test("limit bounds the merged result (default 20, clamped to 1..100)", () => {
    const { db } = fixture();
    expect(searchHub(db, { query: "geo judge" })).toHaveLength(2);
    expect(searchHub(db, { query: "geo judge", limit: 1 })).toHaveLength(1);
    expect(searchHub(db, { query: "geo judge", limit: 0 })).toHaveLength(1);
    expect(searchHub(db, { query: "geo judge", limit: 1000 })).toHaveLength(2);
    expect(searchHub(db, { query: "geo judge", limit: Number.NaN })).toHaveLength(2);
  });

  test("ranks are finite bm25 values; a shorter, newer document with the same word outranks an older one", () => {
    const { db } = fixture();
    for (const hit of dbHits(searchHub(db, { query: "крона" }))) expect(Number.isFinite(hit.score)).toBe(true);
    appendMessage(db, { role: "user", source: "cli", content: "крона ещё раз" }, 4000);
    const hits = searchHub(db, { query: "крона", kinds: ["messages"] });
    expect(ids(hits)).toEqual(["messages:5", "messages:3"]);
  });

  test("bm25 ranks by relevance, not recency: a shorter OLDER document outranks a longer newer one", () => {
    const { db } = fixture();
    appendMessage(db, { role: "user", source: "cli", content: "zebraquux" }, 100); // older, 1 token
    appendMessage(db, { role: "user", source: "cli", content: `zebraquux ${"filler ".repeat(80)}end` }, 9000); // newer, 82 tokens
    const hits = dbHits(searchHub(db, { query: "zebraquux", kinds: ["messages"] }));
    expect(ids(hits)).toEqual(["messages:5", "messages:6"]); // the older short one first
    expect(hits[0]!.score).toBeLessThan(hits[1]!.score);
    // The scan strategy has no relevance signal and stays newest first for the same rows.
    expect(ids(searchHub(db, { query: "zebraquux", kinds: ["messages"] }, LIKE))).toEqual(["messages:6", "messages:5"]);
  });
});

describe("searchHub — LIKE strategy (no FTS5)", () => {
  const QUERIES = ["geo-block", "ГЕОБЛОК", "geo judge", "geo nothing", "крона", "geo", "failed_pre"];

  test("the injected probe selects the scan, which returns the same rows as FTS5, newest first", () => {
    const { db } = fixture();
    for (const query of QUERIES) {
      const fts = searchHub(db, { query });
      const like = dbHits(searchHub(db, { query }, LIKE));
      expect([...ids(like)].sort()).toEqual([...ids(fts)].sort());
      for (const hit of like) {
        expect(hit.score).toBe(0);
        expect(hit.excerpt).toContain("«");
      }
      for (let i = 1; i < like.length; i += 1) expect(like[i - 1]!.createdAt).toBeGreaterThanOrEqual(like[i]!.createdAt);
    }
  });

  test("the scan honours kinds, since and limit like FTS5", () => {
    const { db, geoTask } = fixture();
    expect(ids(searchHub(db, { query: "geo", kinds: ["tasks"] }, LIKE))).toEqual([`tasks:${geoTask}`]);
    expect(ids(searchHub(db, { query: "geo", since: 1200 }, LIKE))).toEqual(["messages:1"]);
    expect(searchHub(db, { query: "geo", limit: 1 }, LIKE)).toHaveLength(1);
    expect(searchHub(db, { query: "geo", kinds: ["bogus"] as unknown as SearchKind[] }, LIKE)).toEqual([]);
  });

  test("a database opened without FTS5 uses the scan without an explicit probe", () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-search-"));
    tempDirs.push(dir);
    const { db, geoTask, rusTask } = fixture(join(dir, "hub.db"), { fts5: false });
    expect(ids(searchHub(db, { query: "geo-bloc", kinds: ["tasks"] }))).toEqual([`tasks:${geoTask}`]);
    expect(ids(searchHub(db, { query: "крона" }))).toEqual([`tasks:${rusTask}`, "messages:3"]);
  });

  test("a probe that says FTS5 but an index that cannot be queried falls back to the scan, never to zero hits", () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-search-"));
    tempDirs.push(dir);
    // No FTS tables exist, yet the injected probe claims they do: the MATCH query throws.
    const { db, geoTask } = fixture(join(dir, "hub.db"), { fts5: false });
    const lying = { fts5: () => true };
    expect([...ids(searchHub(db, { query: "geo-block" }, lying))].sort()).toEqual(both(`messages:1`, `tasks:${geoTask}`));
    expect(ids(searchHub(db, { query: "ГЕОБЛОК" }, lying))).toEqual(["messages:2"]);
    expect(searchHub(db, { query: "geo nothing" }, lying)).toEqual([]);
    for (const hit of dbHits(searchHub(db, { query: "geo-block" }, lying))) expect(hit.score).toBe(0);
  });

  test("the scan excerpt is a window around the match with the match in «…»", () => {
    const { db } = fixture();
    const [hit] = searchHub(db, { query: "geo-block", kinds: ["messages"] }, LIKE);
    expect(hit!.excerpt).toBe("The judge was «geo-blocked» again this morning");
    const long = "x".repeat(200) + " needle here " + "y".repeat(200);
    appendMessage(db, { role: "user", source: "cli", content: `${long}\nsecond line` }, 5000);
    const [window] = searchHub(db, { query: "needle", kinds: ["messages"] }, LIKE);
    expect(window!.excerpt).toBe("…«needle» here…");
    expect(window!.excerpt.length).toBeLessThanOrEqual(SEARCH_EXCERPT_CHARS);
  });

  test("the scan excerpt window never splits a surrogate pair at either boundary", () => {
    const { db } = fixture();
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // Opening boundary: 30 emoji then "!" then the match — `start` (index − 40 = 21) is the LOW half of emoji #11 (units 20–21).
    appendMessage(db, { role: "user", source: "cli", content: `${"😀".repeat(30)}!needle` }, 5000);
    const [opening] = searchHub(db, { query: "needle", kinds: ["messages"] }, LIKE);
    expect(opening!.excerpt).toBe(`…${"😀".repeat(19)}!«needle»`);
    expect(LONE.test(opening!.excerpt)).toBe(false);
    // Closing boundary: a long emoji run after the match, so `end` (start + 120) lands on a high half.
    appendMessage(db, { role: "user", source: "cli", content: `needle ${"😀".repeat(200)}` }, 5001);
    const [closing] = searchHub(db, { query: "needle", kinds: ["messages"] }, LIKE);
    expect(closing!.excerpt).toBe(`«needle» ${"😀".repeat(56)}…`);
    expect(LONE.test(closing!.excerpt)).toBe(false);
  });
});

describe("formatSearchHit", () => {
  const NOON = Date.UTC(2026, 11, 14, 12) / 1000;
  const date = new Date(NOON * 1000);
  const DAY = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

  test("tasks: date, kind, id, status, title, excerpt", () => {
    const hit: SearchHit = { kind: "tasks", id: "t_geo00000001", createdAt: NOON, score: -1, excerpt: "judge is «geo-blocked»\ntoday", status: "done", title: "Fix the judge probe" };
    expect(formatSearchHit(hit)).toBe(`${DAY}  task  t_geo00000001  done  Fix the judge probe  ·  judge is «geo-blocked» today`);
    expect(formatSearchHit({ ...hit, title: "t".repeat(100) })).toContain(`  ${"t".repeat(SEARCH_TITLE_CHARS - 1)}…  ·  `);
    expect(formatSearchHit({ ...hit, excerpt: "e".repeat(300) })).not.toContain("\n");
    expect(formatSearchHit({ ...hit, excerpt: "e".repeat(300) }).endsWith("…")).toBe(true);
    // A cut never splits a surrogate pair: 39 whole emoji and the ellipsis, no lone high surrogate.
    const emoji = formatSearchHit({ ...hit, title: "😀".repeat(100) });
    expect(emoji).toContain(`  ${"😀".repeat((SEARCH_TITLE_CHARS - 2) / 2)}…  ·  `);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji)).toBe(false);
  });

  test("messages: date, kind, role + source (+ task id), excerpt", () => {
    const hit: SearchHit = { kind: "messages", id: 7, createdAt: NOON, score: -1, excerpt: "was «geo-blocked»", role: "assistant", source: "telegram", taskId: "t_geo00000001" };
    expect(formatSearchHit(hit)).toBe(`${DAY}  chat  assistant telegram (t_geo00000001)  ·  was «geo-blocked»`);
    expect(formatSearchHit({ ...hit, taskId: null })).toBe(`${DAY}  chat  assistant telegram  ·  was «geo-blocked»`);
    expect(formatSearchHit({ ...hit, excerpt: "" })).toBe(`${DAY}  chat  assistant telegram (t_geo00000001)  ·  `);
    // System operational notices omit redundant "system system" while preserving distinct sources like "system cron".
    expect(
      formatSearchHit({ ...hit, role: "system", source: "system", taskId: null }),
    ).toBe(`${DAY}  chat  system  ·  was «geo-blocked»`);
    expect(
      formatSearchHit({ ...hit, role: "system", source: "cron", taskId: null }),
    ).toBe(`${DAY}  chat  system cron  ·  was «geo-blocked»`);
  });

  test("searchHub returns operational notices with role 'system' in both FTS5 and LIKE modes", () => {
    const { db } = fixture();
    appendMessage(
      db,
      { role: "system", source: "system", content: "🏁 Wave w99 finished: 3 done, 0 failed" },
      5000,
    );
    const fts = searchHub(db, { query: "w99", kinds: ["messages"] });
    expect(fts).toHaveLength(1);
    expect(fts[0]).toMatchObject({ kind: "messages", role: "system", source: "system", taskId: null });
    expect(formatSearchHit(fts[0]!)).toContain("  chat  system  ·  ");

    const like = searchHub(db, { query: "w99", kinds: ["messages"] }, LIKE);
    expect(like).toHaveLength(1);
    expect(like[0]).toMatchObject({ kind: "messages", role: "system", source: "system", taskId: null });
  });
});
