// SQLITE_BUSY safety (Task 10): the daemon, the CLI and `cron run` all open
// the same hub.db, so a write may collide with another process's lock.
// Task 19 (chat-ops spec §3.6): the messages.attachments_json migration.

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHubState, isSqliteBusyError, openDatabase, setHubState, withSqliteRetry, FTS_TABLES, FTS_TRIGGERS, ftsIndexAvailable, probeFts5 } from "../src/db";
import { appendMessage, createTask, listMessagesSince } from "../src/kanban/state";
import { searchHub, type SearchHit } from "../src/search";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-db-"));
  tempDirs.push(dir);
  return join(dir, "hub.db");
}

describe("isSqliteBusyError", () => {
  test("recognises SQLITE_BUSY / SQLITE_LOCKED codes and the locked message", () => {
    expect(isSqliteBusyError(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBe(true);
    expect(isSqliteBusyError(Object.assign(new Error("x"), { code: "SQLITE_LOCKED" }))).toBe(true);
    expect(isSqliteBusyError(new Error("database table is locked: tasks"))).toBe(true);
    expect(isSqliteBusyError(new Error("no such table: tasks"))).toBe(false);
    expect(isSqliteBusyError("database is locked")).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
  });
});

describe("withSqliteRetry", () => {
  test("retries a write while another connection holds an exclusive lock, then succeeds", async () => {
    const path = tempDbPath();
    const writer = openDatabase(path);
    const reader = openDatabase(path, { busyTimeoutMs: 10 });
    writer.exec("BEGIN EXCLUSIVE");
    // Release the lock shortly; the retry loop must survive until then.
    setTimeout(() => writer.exec("COMMIT"), 150);

    const delays: number[] = [];
    const result = await withSqliteRetry(
      () => {
        setHubState(reader, "k", "v");
        return getHubState(reader, "k");
      },
      { retries: 30, baseDelayMs: 20, sleep: async (ms) => { delays.push(ms); await new Promise((r) => setTimeout(r, ms)); } },
    );
    expect(result).toBe("v");
    expect(delays.length).toBeGreaterThan(0);
    expect(delays.length).toBeLessThanOrEqual(30);
    writer.close();
    reader.close();
  });

  test("gives up after the configured retries and rethrows the busy error", async () => {
    const path = tempDbPath();
    const writer = openDatabase(path);
    const reader = openDatabase(path, { busyTimeoutMs: 5 });
    writer.exec("BEGIN EXCLUSIVE");
    let attempts = 0;
    let caught: unknown;
    try {
      await withSqliteRetry(() => { attempts++; setHubState(reader, "k", "v"); }, { retries: 2, baseDelayMs: 1, sleep: async () => {} });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isSqliteBusyError(caught)).toBe(true);
    expect(attempts).toBe(3);
    writer.exec("ROLLBACK");
    writer.close();
    reader.close();
  });

  test("propagates non-busy errors immediately without retrying", async () => {
    let attempts = 0;
    await expect(
      withSqliteRetry(() => { attempts++; throw new Error("no such table: nope"); }, { retries: 5, sleep: async () => {} }),
    ).rejects.toThrow("no such table");
    expect(attempts).toBe(1);
  });
});

describe("openDatabase", () => {
  test("applies the requested busy_timeout and runs migrations", () => {
    const path = tempDbPath();
    const db = openDatabase(path, { busyTimeoutMs: 1234 });
    const row = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
    expect(row?.timeout).toBe(1234);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()?.n).toBe(0);
    db.close();
  });

  test("a second connection can open while the first holds a WAL write lock", () => {
    const path = tempDbPath();
    const first: Database = openDatabase(path);
    first.exec("BEGIN IMMEDIATE");
    // WAL readers are not blocked by a writer, so opening + reading works.
    const second = openDatabase(path, { busyTimeoutMs: 50 });
    expect(getHubState(second, "nothing")).toBeNull();
    first.exec("ROLLBACK");
    first.close();
    second.close();
  });
});

describe("attachments_json migration (chat-ops spec §3.6)", () => {
  test("a user_version 1 database gains attachments_json ('[]' on old rows) and last_exit_code and moves to user_version 3", () => {
    const path = tempDbPath();
    // Build the pre-migration database exactly as migration 1 left it: the
    // old messages table (no attachments column) and the cron_state table
    // (no last_exit_code column) at user_version 1.
    const legacy = new Database(path, { create: true });
    legacy.exec(`
      CREATE TABLE messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    TEXT,
        role       TEXT NOT NULL,
        source     TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE cron_state (
        job_id       TEXT PRIMARY KEY,
        last_run_at  INTEGER,
        last_output  TEXT,
        last_status  TEXT,
        last_error   TEXT,
        next_run_at  INTEGER
      );
    `);
    legacy.exec(
      "INSERT INTO messages (role, source, content, created_at) VALUES ('user', 'cli', 'old row', 1700000000)",
    );
    legacy.exec("PRAGMA user_version = 1");
    const versionBefore = legacy.query<{ user_version: number }, []>("PRAGMA user_version").get();
    expect(versionBefore?.user_version).toBe(1);
    legacy.close();

    // Opening through openDatabase applies migrations 2, 3, 4, 5 and 6.
    const db = openDatabase(path);
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(6);
    expect(
      db
        .query<{ name: string }, []>("PRAGMA table_info(cron_state)")
        .all()
        .some((column) => column.name === "last_exit_code"),
    ).toBe(true);
    const old = db
      .query<{ content: string; attachments_json: string }, []>(
        "SELECT content, attachments_json FROM messages WHERE content = 'old row'",
      )
      .get();
    expect(old?.attachments_json).toBe("[]");
    db.close();
  });

  test("a fresh database has the attachments_json column with default '[]'", () => {
    const db = openDatabase(tempDbPath());
    const columns = db
      .query<{ name: string; dflt_value: string | null }, []>("PRAGMA table_info(messages)")
      .all();
    const attachments = columns.find((column) => column.name === "attachments_json");
    expect(attachments).toBeDefined();
    expect(attachments!.dflt_value).toBe("'[]'");
    db.close();
  });

  test("appendMessage without attachments stores [] and listMessagesSince returns attachments: []", () => {
    const db = openDatabase(tempDbPath());
    const stored = appendMessage(db, { taskId: null, role: "user", source: "cli", content: "hello" }, 1700000001);
    expect(stored.attachments).toEqual([]);
    const raw = db
      .query<{ attachments_json: string }, [number]>("SELECT attachments_json FROM messages WHERE id = ?")
      .get(stored.id);
    expect(raw?.attachments_json).toBe("[]");
    const listed = listMessagesSince(db, 0);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.attachments).toEqual([]);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// cron_state.last_exit_code migration (chat-ops spec §4.1)
// ---------------------------------------------------------------------------

describe("cron_state.last_exit_code migration (chat-ops spec §4.1)", () => {
  test("a fresh database is at user_version 6 and cron_state has last_exit_code", () => {
    const db = openDatabase(tempDbPath());
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(6);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(cron_state)").all();
    expect(columns.some((column) => column.name === "last_exit_code")).toBe(true);
    db.close();
  });

  test("a user_version 2 database gains last_exit_code and keeps last_output rows", () => {
    const path = tempDbPath();
    // Build the pre-migration database exactly as migration 2 left it: the
    // messages table WITH attachments_json (migration 2 already ran) and the
    // cron_state table WITHOUT last_exit_code, at user_version 2 — so only
    // migration 3 has to run.
    const legacy = new Database(path, { create: true });
    legacy.exec(`
      CREATE TABLE messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    TEXT,
        role       TEXT NOT NULL,
        source     TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE cron_state (
        job_id       TEXT PRIMARY KEY,
        last_run_at  INTEGER,
        last_output  TEXT,
        last_status  TEXT,
        last_error   TEXT,
        next_run_at  INTEGER
      );
    `);
    legacy.exec("INSERT INTO cron_state (job_id, last_output, last_status) VALUES ('watch', 'keep me', 'ok')");
    legacy.exec("PRAGMA user_version = 2");
    legacy.close();

    const db = openDatabase(path);
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(6);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(cron_state)").all();
    expect(columns.some((column) => column.name === "last_exit_code")).toBe(true);
    const row = db
      .query<{ last_output: string; last_status: string; last_exit_code: number | null }, [string]>(
        "SELECT last_output, last_status, last_exit_code FROM cron_state WHERE job_id = ?",
      )
      .get("watch");
    expect(row?.last_output).toBe("keep me");
    expect(row?.last_status).toBe("ok");
    expect(row?.last_exit_code).toBeNull();
    db.close();
  });
});

// ---------------------------------------------------------------------------

describe("FTS5 schema (chat-ops spec §8)", () => {
  const schemaNames = (db: Database, type: "table" | "trigger"): string[] =>
    db
      .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name")
      .all(type)
      .map((row) => row.name);
  const matches = (db: Database, fts: "messages_fts" | "tasks_fts", expr: string): number[] =>
    db.query<{ rowid: number }, [string]>(`SELECT rowid FROM ${fts} WHERE ${fts} MATCH ?`).all(expr).map((row) => row.rowid);
  const userVersion = (db: Database): number => db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? -1;
  const hitIds = (hits: SearchHit[]): string[] => hits.map((hit) => `${hit.kind}:${hit.id}`);

  test("a fresh database has both FTS5 tables, their six triggers and user_version 6", () => {
    const db = openDatabase(tempDbPath());
    expect(userVersion(db)).toBe(6);
    const tables = schemaNames(db, "table");
    for (const table of FTS_TABLES) expect(tables).toContain(table);
    const triggers = schemaNames(db, "trigger");
    for (const trigger of FTS_TRIGGERS) expect(triggers).toContain(trigger);
    expect(probeFts5(db)).toBe(true);
    expect(ftsIndexAvailable(db)).toBe(true);
    db.close();
  });

  test("inserts, updates of indexed columns and deletes keep the index in sync", () => {
    const db = openDatabase(tempDbPath());
    appendMessage(db, { role: "user", source: "cli", content: "Геоблок судьи" }, 1);
    const task = createTask(db, { title: "Cron from chat", body: "hot reload", projectSlug: "demo", workflow: "single-pass" }, 1);
    expect(matches(db, "messages_fts", '"геоблок"')).toEqual([1]);
    expect(matches(db, "tasks_fts", '"hot"*')).toEqual([1]);
    db.exec(`UPDATE tasks SET title = 'Renamed job' WHERE id = '${task.id}'`);
    expect(matches(db, "tasks_fts", '"renamed"*')).toEqual([1]);
    expect(matches(db, "tasks_fts", '"cron"*')).toEqual([]);
    db.exec(`UPDATE tasks SET status = 'done' WHERE id = '${task.id}'`); // not an indexed column
    expect(matches(db, "tasks_fts", '"hot"*')).toEqual([1]);
    db.exec(`DELETE FROM tasks WHERE id = '${task.id}'`);
    expect(matches(db, "tasks_fts", '"hot"*')).toEqual([]);
    expect(db.query<{ total: number }, []>("SELECT count(*) AS total FROM tasks_fts_docsize").get()?.total).toBe(0);
    db.close();
  });

  test("a database written without FTS5 (user_version 6, no indexes) is upgraded and backfilled on the next open", () => {
    const path = tempDbPath();
    const noFts = openDatabase(path, { fts5: false });
    expect(userVersion(noFts)).toBe(6);
    expect(ftsIndexAvailable(noFts)).toBe(false);
    expect(schemaNames(noFts, "table").filter((name) => name.endsWith("_fts"))).toEqual([]);
    appendMessage(noFts, { role: "assistant", source: "telegram", content: "The judge was geo-blocked" }, 10);
    const task = createTask(noFts, { title: "Проверка крона", projectSlug: "demo", workflow: "single-pass" }, 20);
    expect(hitIds(searchHub(noFts, { query: "geo-bloc" }))).toEqual(["messages:1"]); // LIKE strategy
    noFts.close();

    const db = openDatabase(path);
    expect(userVersion(db)).toBe(6);
    expect(ftsIndexAvailable(db)).toBe(true);
    expect(hitIds(searchHub(db, { query: "geo-bloc" }))).toEqual(["messages:1"]);
    expect(hitIds(searchHub(db, { query: "крона" }))).toEqual([`tasks:${task.id}`]);
    expect(searchHub(db, { query: "geo-bloc" }, { fts5: () => false })).toHaveLength(1);
    db.close();
  });

  test("a stale index (rows written behind a dropped trigger) is rebuilt on open", () => {
    const path = tempDbPath();
    const db = openDatabase(path);
    appendMessage(db, { role: "user", source: "cli", content: "indexed one" }, 1);
    db.exec("DROP TRIGGER messages_fts_ai");
    appendMessage(db, { role: "user", source: "cli", content: "behind the index" }, 2);
    expect(matches(db, "messages_fts", '"behind"*')).toEqual([]);
    db.close();

    const reopened = openDatabase(path);
    expect(schemaNames(reopened, "trigger")).toContain("messages_fts_ai");
    expect(matches(reopened, "messages_fts", '"behind"*')).toEqual([2]);
    expect(hitIds(searchHub(reopened, { query: "behind" }))).toEqual(["messages:2"]);
    reopened.close();
  });

  test("an emptied or ghost-bearing index is rebuilt on open", () => {
    const path = tempDbPath();
    const db = openDatabase(path);
    appendMessage(db, { role: "user", source: "cli", content: "first" }, 1);
    appendMessage(db, { role: "user", source: "cli", content: "second" }, 2);
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('delete-all')");
    expect(matches(db, "messages_fts", '"first"*')).toEqual([]);
    db.close();
    const afterEmpty = openDatabase(path);
    expect(hitIds(searchHub(afterEmpty, { query: "first" }))).toEqual(["messages:1"]);
    afterEmpty.exec("INSERT INTO messages_fts(rowid, content) VALUES (999, 'ghost row')");
    expect(afterEmpty.query<{ total: number }, []>("SELECT count(*) AS total FROM messages_fts_docsize").get()?.total).toBe(3);
    afterEmpty.close();
    const afterGhost = openDatabase(path);
    expect(afterGhost.query<{ total: number }, []>("SELECT count(*) AS total FROM messages_fts_docsize").get()?.total).toBe(2);
    expect(hitIds(searchHub(afterGhost, { query: "ghost" }))).toEqual([]);
    afterGhost.close();
  });

  test("without FTS5 the schema stops at user_version 4 with no indexes and search scans the tables", () => {
    const db = openDatabase(tempDbPath(), { fts5: false });
    appendMessage(db, { role: "user", source: "cli", content: "Геоблок судьи" }, 1);
    const task = createTask(db, { title: "Cron from chat", body: "", projectSlug: "demo", workflow: "single-pass" }, 1);
    expect(schemaNames(db, "table").some((name) => name.includes("fts"))).toBe(false);
    expect(hitIds(searchHub(db, { query: "ГЕОБЛОК" }))).toEqual(["messages:1"]);
    expect(hitIds(searchHub(db, { query: "cron" }))).toEqual([`tasks:${task.id}`]);
    db.close();
  });

  test("an open contended by another writer skips the integrity probe and keeps the connection's busy_timeout", () => {
    const path = tempDbPath();
    const writer = openDatabase(path);
    appendMessage(writer, { role: "user", source: "cli", content: "held by the writer" }, 1);
    writer.exec("BEGIN IMMEDIATE"); // the write lock, as a daemon mid-transaction holds it
    const contended = openDatabase(path);
    try {
      // Skipped, not waited for: the index is still searched through the WAL snapshot.
      expect(contended.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
      expect(hitIds(searchHub(contended, { query: "writer" }))).toEqual(["messages:1"]);
      // The restored timeout is live: with the lock still held, a write waits for it and then fails busy — never at once.
      contended.exec("PRAGMA busy_timeout = 200");
      const started = performance.now();
      let thrown: unknown;
      try {
        appendMessage(contended, { role: "user", source: "cli", content: "must wait" }, 2);
      } catch (err) {
        thrown = err;
      }
      expect(isSqliteBusyError(thrown)).toBe(true);
      expect(performance.now() - started).toBeGreaterThanOrEqual(150);
    } finally {
      contended.close();
      writer.exec("ROLLBACK");
      writer.close();
    }
    const calm = openDatabase(path);
    expect(calm.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
    calm.close();
  });
});
