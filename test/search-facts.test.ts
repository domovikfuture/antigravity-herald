// Facts search (memory-facts II spec §4.3): the `facts` kind is a plain scan
// over user.md, memory.md and every configured project's projects/<slug>/
// memory.md — loadFactDocuments reads the files whole (no prompt clamp),
// searchHub appends the facts hits after the database hits, and the default
// search (no kinds) never touches the memory files. The db fixture mirrors
// test/search.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema, type AppConfig } from "../src/config";
import { openDatabase } from "../src/db";
import { appendMessage, createTask } from "../src/kanban/state";
import { loadProjectMemory } from "../src/memory";
import {
  DEFAULT_SEARCH_KINDS,
  SEARCH_EXCERPT_CHARS,
  SEARCH_KINDS,
  SearchError,
  formatSearchHit,
  loadFactDocuments,
  searchFacts,
  searchHub,
  type FactDocument,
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

/** A real AppConfig (schema defaults filled in) with only what the facts scan reads: projects + memory limits. */
function makeConfig(projects: { slug: string; paths: string[] }[] = [], memory?: Record<string, number>): AppConfig {
  return appConfigSchema.parse({
    profile: "tests",
    projects,
    ...(memory === undefined ? {} : { memory }),
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface DbFixture {
  db: Database;
  geoTask: string;
  cronTask: string;
  rusTask: string;
}

/** Three tasks and four messages mixing Latin and Cyrillic text (copied from test/search.test.ts). */
function fixture(): DbFixture {
  const db = openDatabase(":memory:");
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
const both = (...listed: string[]): string[] => [...listed].sort();

const USER_MD = "<!-- profile -->\nПользователь: отвечает на русском; память ведёт в memory\n\nPrefers concise answers\n";
const MEMORY_MD = "Work projects live in ~/Desktop/Работа/\nMax 2 parallel worktrees (18 GB RAM); память = memory \nТесты: bun test && bun x tsc --noEmit\n";
const HERALD_MD = "Run gates: bun test before every merge\nherald search scans memory files in test runs\n";

interface FactsFixture {
  home: string;
  config: AppConfig;
  documents: FactDocument[];
}

/**
 * The facts fixture used by most tests: a hub home with user.md, memory.md and
 * one project facts file (herald); esimplusme is configured but has NO facts
 * file. The wording carries `memory` exactly once in each of user.md,
 * memory.md and the herald file, so a single-token query observes pure file
 * order across all three sources.
 */
function factsHome(): FactsFixture {
  const home = mkdtempSync(join(tmpdir(), "herald-search-facts-"));
  tempDirs.push(home);
  writeFileSync(join(home, "user.md"), USER_MD, "utf8");
  writeFileSync(join(home, "memory.md"), MEMORY_MD, "utf8");
  mkdirSync(join(home, "projects", "herald"), { recursive: true });
  writeFileSync(join(home, "projects", "herald", "memory.md"), HERALD_MD, "utf8");
  const config = makeConfig([
    { slug: "herald", paths: [join(home, "herald")] },
    { slug: "esimplusme", paths: [join(home, "esimplusme")] },
  ]);
  return { home, config, documents: loadFactDocuments(home, config) };
}

// ---------------------------------------------------------------------------
// loadFactDocuments
// ---------------------------------------------------------------------------

describe("loadFactDocuments", () => {
  test("entries in file order with the id/title contract; comment and blank lines are not documents", () => {
    const { documents } = factsHome();
    expect(documents.map((doc) => doc.id)).toEqual([
      "user#1",
      "user#2",
      "memory#1",
      "memory#2",
      "memory#3",
      "project/herald#1",
      "project/herald#2",
    ]);
    expect(documents.map((doc) => doc.title)).toEqual([
      "user.md",
      "user.md",
      "memory.md",
      "memory.md",
      "memory.md",
      "project herald facts",
      "project herald facts",
    ]);
    // The `<!-- profile -->` comment line and the blank line are not documents.
    expect(documents[0]!.text).toBe("Пользователь: отвечает на русском; память ведёт в memory");
    expect(documents[1]!.text).toBe("Prefers concise answers");
    // The entry line is NOT trimmed: the trailing space of memory#2 is kept.
    expect(documents[3]!.text).toBe("Max 2 parallel worktrees (18 GB RAM); память = memory ");
  });

  test("missing, unreadable (directory) and empty sources contribute nothing and never throw", () => {
    const home = mkdtempSync(join(tmpdir(), "herald-search-facts-"));
    tempDirs.push(home);
    // A configured project whose facts file is missing entirely.
    mkdirSync(join(home, "projects", "esimplusme"), { recursive: true });
    const withMissing = makeConfig([{ slug: "esimplusme", paths: [home] }]);
    expect(loadFactDocuments(home, withMissing)).toEqual([]);
    // A project whose facts file is a DIRECTORY named memory.md (unreadable).
    mkdirSync(join(home, "projects", "broken"), { recursive: true });
    mkdirSync(join(home, "projects", "broken", "memory.md"));
    const withBroken = makeConfig([{ slug: "broken", paths: [home] }]);
    expect(loadFactDocuments(home, withBroken)).toEqual([]);
    // The same for user.md as a directory in the hub home.
    mkdirSync(join(home, "user.md"));
    expect(loadFactDocuments(home, withBroken)).toEqual([]);
    // An empty home (no files at all).
    const empty = mkdtempSync(join(tmpdir(), "herald-search-facts-"));
    tempDirs.push(empty);
    expect(loadFactDocuments(empty, makeConfig([]))).toEqual([]);
  });

  test("an over-limit facts file is read whole: entries past the prompt clamp stay searchable", () => {
    const home = mkdtempSync(join(tmpdir(), "herald-search-facts-"));
    tempDirs.push(home);
    mkdirSync(join(home, "projects", "herald"), { recursive: true });
    const entries = Array.from(
      { length: 5 },
      (_, index) => `- Over-limit entry number ${index + 1} with plenty of padding text to push the file past the clamp`,
    );
    writeFileSync(join(home, "projects", "herald", "memory.md"), `${entries.join("\n")}\n`, "utf8");
    const config = makeConfig([{ slug: "herald", paths: [home] }], { projectMaxChars: 40 });
    const documents = loadFactDocuments(home, config);
    const projectDocs = documents.filter((doc) => doc.id.startsWith("project/herald#"));
    // All 5 entries are documents although memory.projectMaxChars = 40 clamps the prompt text.
    expect(projectDocs.map((doc) => doc.id)).toEqual([
      "project/herald#1",
      "project/herald#2",
      "project/herald#3",
      "project/herald#4",
      "project/herald#5",
    ]);
    expect(loadProjectMemory(home, "herald", config).truncated).toBe(true);
    const hits = searchFacts(documents, { query: "entry 5" });
    expect(ids(hits)).toEqual(["facts:project/herald#5"]);
  });
});

// ---------------------------------------------------------------------------
// searchHub — the facts kind
// ---------------------------------------------------------------------------

describe("searchHub — facts kind", () => {
  test("case-insensitive Cyrillic, AND of tokens, and the exact facts hit shape", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    const hits = searchHub(db, { query: "работа", kinds: ["facts"] }, { facts: documents });
    expect(ids(hits)).toEqual(["facts:memory#1"]);
    // "BUN TEST" lower-cases to an AND of both tokens.
    expect(ids(searchHub(db, { query: "BUN TEST", kinds: ["facts"] }, { facts: documents }))).toEqual([
      "facts:memory#3",
      "facts:project/herald#1",
    ]);
    expect(ids(searchHub(db, { query: "bun nothing", kinds: ["facts"] }, { facts: documents }))).toEqual([]);
    // Exactly these four keys, in this order (the CLI's --json prints them as is).
    const [hit] = hits;
    expect(hit).toEqual({ kind: "facts", id: "memory#1", title: "memory.md", excerpt: "Work projects live in ~/Desktop/«Работа»/" });
    expect(Object.keys(hit!)).toEqual(["kind", "id", "title", "excerpt"]);
  });

  test("ranking: a document matching every token wins; ties keep file order and entry order", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    // Every token must be present (spec §4.3 AND rule): only project/herald#2 holds both
    // "test" and "herald" — and it is the LAST document in file order, yet the only hit.
    expect(ids(searchHub(db, { query: "test herald", kinds: ["facts"] }, { facts: documents }))).toEqual([
      "facts:project/herald#2",
    ]);
    // One token present in each of the three files → pure file order (the count/file-order tie-break).
    expect(ids(searchHub(db, { query: "memory", kinds: ["facts"] }, { facts: documents }))).toEqual([
      "facts:user#1",
      "facts:memory#2",
      "facts:project/herald#2",
    ]);
  });

  test("limit bounds the facts hits and clamps like the database kinds", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    const all = searchHub(db, { query: "e", kinds: ["facts"] }, { facts: documents });
    expect(all.length).toBeGreaterThan(2);
    expect(searchHub(db, { query: "e", kinds: ["facts"], limit: 2 }, { facts: documents })).toHaveLength(2);
    expect(searchHub(db, { query: "e", kinds: ["facts"], limit: 0 }, { facts: documents })).toHaveLength(1);
    expect(searchHub(db, { query: "e", kinds: ["facts"], limit: 1000 }, { facts: documents })).toHaveLength(all.length);
    expect(all.length).toBeLessThanOrEqual(100);
  });

  test("since does not filter facts (they carry no timestamp)", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    const plain = ids(searchHub(db, { query: "memory", kinds: ["facts"] }, { facts: documents }));
    const since = ids(searchHub(db, { query: "memory", kinds: ["facts"], since: 9999999999 }, { facts: documents }));
    expect(plain.length).toBeGreaterThan(0);
    expect(since).toEqual(plain);
  });

  test("an empty query throws SearchError on the facts kind too", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    expect(() => searchHub(db, { query: '... ""', kinds: ["facts"] }, { facts: documents })).toThrow(SearchError);
    expect(() => searchFacts(documents, { query: "---" })).toThrow(SearchError);
    expect(() => searchFacts(documents, { query: "---" })).toThrow("search: empty query");
  });

  test("facts without deps.facts, unknown kinds and an empty kinds list all yield no hits", () => {
    const { db } = fixture();
    factsHome();
    expect(searchHub(db, { query: "memory", kinds: ["facts"] })).toEqual([]);
    expect(searchHub(db, { query: "memory", kinds: ["bogus"] as unknown as SearchKind[] })).toEqual([]);
    expect(searchHub(db, { query: "memory", kinds: [] })).toEqual([]);
  });

  test("the fts5 probe is never consulted for facts", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    let calls = 0;
    const probe = {
      fts5: (): boolean => {
        calls += 1;
        return false;
      },
      facts: documents,
    };
    searchHub(db, { query: "memory", kinds: ["facts"] }, probe);
    expect(calls).toBe(0);
    searchHub(db, { query: "memory", kinds: ["tasks"] }, probe);
    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The default path and mixed kinds
// ---------------------------------------------------------------------------

describe("the default path and mixed kinds", () => {
  test("THE DEFAULT PATH PIN: deps.facts never changes the default tasks+messages search", () => {
    const { db, geoTask } = fixture();
    const facts: FactDocument[] = [{ id: "memory#1", title: "memory.md", text: "the judge is geo-blocked today" }];
    const expected = both(`tasks:${geoTask}`, "messages:1");
    expect([...ids(searchHub(db, { query: "geo-block" }))].sort()).toEqual(expected);
    expect([...ids(searchHub(db, { query: "geo-block" }, { facts }))].sort()).toEqual(expected);
    expect([...ids(searchHub(db, { query: "geo-block" }, LIKE))].sort()).toEqual(expected);
    expect([...ids(searchHub(db, { query: "geo-block" }, { fts5: () => false, facts }))].sort()).toEqual(expected);
    for (const hits of [searchHub(db, { query: "geo-block" }, { facts }), searchHub(db, { query: "geo-block" })]) {
      expect(ids(hits)).not.toContain("facts:memory#1");
    }
    // A word that only the memory files contain: the default search returns nothing.
    expect(searchHub(db, { query: "работа" })).toEqual([]);
    expect(searchHub(db, { query: "работа" }, { facts })).toEqual([]);
  });

  test("mixed kinds: database hits come before facts hits regardless of the kinds order", () => {
    const { db, geoTask } = fixture();
    const facts: FactDocument[] = [{ id: "memory#1", title: "memory.md", text: "the judge is geo-blocked today" }];
    expect(ids(searchHub(db, { query: "geo-block", kinds: ["tasks", "facts"] }, { facts }))).toEqual([
      `tasks:${geoTask}`,
      "facts:memory#1",
    ]);
    expect(ids(searchHub(db, { query: "geo-block", kinds: ["facts", "tasks"] }, { facts }))).toEqual([
      `tasks:${geoTask}`,
      "facts:memory#1",
    ]);
  });
});

// ---------------------------------------------------------------------------
// searchFacts
// ---------------------------------------------------------------------------

describe("searchFacts", () => {
  test("same hits as the facts slice of searchHub, with the same limit rules", () => {
    const { db } = fixture();
    const { documents } = factsHome();
    const viaHub = searchHub(db, { query: "работа", kinds: ["facts"] }, { facts: documents });
    const direct = searchFacts(documents, { query: "работа" });
    expect(ids(direct)).toEqual(ids(viaHub));
    expect(direct.map((hit) => hit.excerpt)).toEqual(viaHub.map((hit) => hit.excerpt));
    const all = searchFacts(documents, { query: "e" });
    expect(all).toHaveLength(searchHub(db, { query: "e", kinds: ["facts"] }, { facts: documents }).length);
    expect(searchFacts(documents, { query: "e", limit: 2 })).toHaveLength(2);
    expect(searchFacts(documents, { query: "e", limit: 0 })).toHaveLength(1);
    expect(searchFacts(documents, { query: "e", limit: 1000 })).toHaveLength(all.length);
  });
});

// ---------------------------------------------------------------------------
// Fact excerpts
// ---------------------------------------------------------------------------

describe("fact excerpts", () => {
  const hitExcerpt = (text: string, query: string): string =>
    searchFacts([{ id: "memory#1", title: "memory.md", text }], { query })[0]!.excerpt;

  test("one-lined entry; only the words holding a token are marked; overlapping ranges merge", () => {
    // One line, whitespace collapsed; only the words holding a token get «…».
    expect(hitExcerpt("Run gates: bun test   before\nevery merge", "bun merge")).toBe("Run gates: «bun» test before every «merge»");
    // Both whole words are marked ("geo-bloc" sits inside "geo-block" and "geo-blocked").
    expect(hitExcerpt("geo-block geo-blocked today", "geo-bloc")).toBe("«geo-block» «geo-blocked» today");
    expect(hitExcerpt("bun test", "bun test")).toBe("«bun» «test»");
    // Both tokens land in the same word: the ranges overlap and merge, marked once.
    expect(hitExcerpt("unbun", "bun unbun")).toBe("«unbun»");
  });

  test("clamped to SEARCH_EXCERPT_CHARS, ending in … and never splitting a surrogate pair", () => {
    const text = `hit ${"x".repeat(150)}${"😀".repeat(80)}`;
    const [long] = searchFacts([{ id: "memory#1", title: "memory.md", text }], { query: "hit" });
    expect(long!.excerpt.startsWith("«hit»")).toBe(true);
    expect(long!.excerpt.length).toBeLessThanOrEqual(SEARCH_EXCERPT_CHARS);
    expect(long!.excerpt.endsWith("…")).toBe(true);
    const tail = long!.excerpt.charCodeAt(long!.excerpt.length - 1);
    expect(tail >= 0xd800 && tail <= 0xdbff).toBe(false);
    // An entry shorter than the limit comes back whole without an ellipsis.
    const [short] = searchFacts([{ id: "memory#1", title: "memory.md", text: "short note" }], { query: "note" });
    expect(short!.excerpt).toBe("short «note»");
    expect(short!.excerpt.includes("…")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Formatting and pins
// ---------------------------------------------------------------------------

describe("formatting and pins", () => {
  test("formatSearchHit renders the facts line: kind, id, title, excerpt, two spaces between fields", () => {
    expect(formatSearchHit({ kind: "facts", id: "memory#2", title: "project herald facts", excerpt: "a «b» c" })).toBe(
      "facts  memory#2  project herald facts  ·  a «b» c",
    );
    // A multi-line excerpt and title come back as one line.
    expect(formatSearchHit({ kind: "facts", id: "memory#2", title: "project\nherald facts", excerpt: "a\nb" })).toBe(
      "facts  memory#2  project herald facts  ·  a b",
    );
  });

  test("kind pins: SEARCH_KINDS and DEFAULT_SEARCH_KINDS", () => {
    expect([...SEARCH_KINDS]).toEqual(["tasks", "messages", "facts"]);
    expect([...DEFAULT_SEARCH_KINDS]).toEqual(["tasks", "messages"]);
  });
});
