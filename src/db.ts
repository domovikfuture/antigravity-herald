import { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// FTS5 objects (chat-ops spec §8)
// ---------------------------------------------------------------------------

/**
 * Full-text indexes over the two tables users search: `messages_fts` (chat
 * history) and `tasks_fts` (title, body, result summary, error). Both are FTS5
 * external-content tables — the text stays in the content table, the index
 * holds tokens only — kept in sync by triggers, so every writer (this code or
 * an older binary) keeps them current without knowing about them.
 * `messages.id` is an INTEGER PRIMARY KEY and is the `content_rowid` directly;
 * `tasks.id` is TEXT (not a rowid alias — `content_rowid='id'` fails with
 * "datatype mismatch"), so `tasks_fts` is keyed by the implicit rowid.
 */
const FTS_DDL: Record<FtsTable, string> = {
  messages_fts: `
CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;`,
  tasks_fts: `
CREATE VIRTUAL TABLE tasks_fts USING fts5(title, body, result_summary, error_text, content='tasks');
CREATE TRIGGER tasks_fts_ai AFTER INSERT ON tasks BEGIN
  INSERT INTO tasks_fts(rowid, title, body, result_summary, error_text) VALUES (new.rowid, new.title, new.body, new.result_summary, new.error_text);
END;
CREATE TRIGGER tasks_fts_ad AFTER DELETE ON tasks BEGIN
  INSERT INTO tasks_fts(tasks_fts, rowid, title, body, result_summary, error_text) VALUES ('delete', old.rowid, old.title, old.body, old.result_summary, old.error_text);
END;
CREATE TRIGGER tasks_fts_au AFTER UPDATE OF title, body, result_summary, error_text ON tasks BEGIN
  INSERT INTO tasks_fts(tasks_fts, rowid, title, body, result_summary, error_text) VALUES ('delete', old.rowid, old.title, old.body, old.result_summary, old.error_text);
  INSERT INTO tasks_fts(rowid, title, body, result_summary, error_text) VALUES (new.rowid, new.title, new.body, new.result_summary, new.error_text);
END;`,
};

/**
 * Ordered schema migrations applied via `PRAGMA user_version`.
 * Migration `n` bumps `user_version` to `n + 1`; opening an already-migrated
 * database is a no-op.
 */
const MIGRATIONS: string[] = [
  // Migration 1: initial schema (six tables; semantics in spec sections 5.3-5.6).
  `
CREATE TABLE hub_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT,
  role       TEXT NOT NULL,              -- 'user' | 'assistant' | 'system'
  source     TEXT NOT NULL,              -- 'cli' | 'telegram' | 'system' | 'cron'
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL             -- unix seconds
);
CREATE INDEX idx_messages_task_id ON messages(task_id, id);

CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,      -- 't_' + 12 hex chars
  title           TEXT NOT NULL,
  body            TEXT NOT NULL DEFAULT '',
  project_slug    TEXT NOT NULL,
  workflow        TEXT NOT NULL CHECK (workflow IN ('single-pass', 'gated')),
  status          TEXT NOT NULL DEFAULT 'ready'
                  CHECK (status IN ('todo', 'ready', 'in_progress', 'waiting_approval', 'blocked', 'done', 'failed', 'cancelled')),
  priority        INTEGER NOT NULL DEFAULT 0,
  depends_on_json TEXT NOT NULL DEFAULT '[]',   -- JSON array of task ids
  acp_session_id  TEXT,
  retry_after     INTEGER,               -- unix seconds; NULL = no backoff
  fail_count      INTEGER NOT NULL DEFAULT 0,
  result_summary  TEXT,
  error_text      TEXT,
  workspace_path  TEXT,
  branch_name     TEXT,
  base_commit     TEXT,
  created_at      INTEGER NOT NULL,      -- unix seconds
  updated_at      INTEGER NOT NULL,
  started_at      INTEGER,
  completed_at    INTEGER
);
CREATE INDEX idx_tasks_status_ready ON tasks(status, retry_after, priority DESC, created_at, id);

CREATE TABLE task_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,            -- 'created'|'promoted'|'started'|'worktree_ready'|'waiting_approval'|'approval_resolved'|'completed'|'failed'|'blocked'|'unblocked'|'retried'|'cancelled'|'quota_retry'|'recovered'|'blocked_question' (Telegram reply routing)
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_task_events_task_id ON task_events(task_id, id);

CREATE TABLE cron_state (
  job_id       TEXT PRIMARY KEY,
  last_run_at  INTEGER,
  last_output  TEXT,
  last_status  TEXT,                     -- e.g. 'ok' | 'error' | 'unchanged'
  last_error   TEXT,
  next_run_at  INTEGER
);

CREATE TABLE approvals (
  id             TEXT PRIMARY KEY,
  task_id        TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  acp_session_id TEXT,
  tool_call_id   TEXT,
  preview        TEXT NOT NULL,          -- command / tool args, secrets redacted by the caller
  status         TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'approved' | 'denied' | 'timeout' | 'cancelled'
  resolved_by    TEXT,                   -- 'cli' | 'telegram' | 'timeout' | 'system' (startup recovery cancels)
  created_at     INTEGER NOT NULL,
  resolved_at    INTEGER
);
CREATE INDEX idx_approvals_task_id ON approvals(task_id, status);
`,

  // Migration 2 (chat-ops spec §3.6): the attachment list of a message as a
  // JSON array of {path, kind, mimeType, bytes, name}; '[]' for every older row.
  `
ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
`,

  // Migration 3 (chat-ops spec §4.1): exit code of the last script job run;
  // NULL for older rows and non-script jobs.
  `
ALTER TABLE cron_state ADD COLUMN last_exit_code INTEGER;
`,

  // Migration 4 (chat-ops spec §8): FTS5 indexes over messages and tasks with
  // their sync triggers and the backfill of existing rows. Not plain SQL:
  // `runMigrations` calls `createFtsObjects` for this step, which creates the
  // objects per content table (an FTS5 external-content table cannot precede
  // its content table) or skips them on a build without FTS5;
  // `ensureFtsSchema` completes the set on a later open.
  "",

  // Migration 5 (v0.6.0): task complexity tier ('normal' | 'complex') for
  // routing complex tasks to models.complexWorker.
  `
ALTER TABLE tasks ADD COLUMN complexity TEXT NOT NULL DEFAULT 'normal';
`,

  // Migration 6 (v0.7.0): optional wave_id grouping tasks into dependency DAG waves.
  `
ALTER TABLE tasks ADD COLUMN wave_id TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_wave_id ON tasks(wave_id);
`,

  // Migration 7 (v0.9.0): PR URL, saved diff/commits snapshot, worktree GC timestamp,
  // and per-stage task_attempts table for analytics & attempt timeline.
  "",
];

/** Index of the FTS5 migration in `MIGRATIONS`. */
const FTS_MIGRATION = 3;
/** Index of the tasks.complexity migration in `MIGRATIONS`. */
const COMPLEXITY_MIGRATION = 4;
/** Index of the tasks.wave_id migration in `MIGRATIONS`. */
const WAVE_MIGRATION = 5;
/** Index of the v0.9.0 migration in `MIGRATIONS`. */
const V090_MIGRATION = 6;

function getUserVersion(db: Database): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Applies the pending migrations. `fts5` false leaves the FTS5 migration out
 * (a build without FTS5 would fail on `CREATE VIRTUAL TABLE … fts5`) but still
 * advances `user_version`, so the version never depends on the build. The FTS5
 * objects are created per content table: an FTS5 external-content table cannot
 * be created before its content table exists.
 */
function runMigrations(db: Database, fts5: boolean): void {
  const current = getUserVersion(db);
  for (let version = current; version < MIGRATIONS.length; version++) {
    const apply = db.transaction(() => {
      if (version === FTS_MIGRATION) {
        if (fts5) createFtsObjects(db);
      } else if (version === COMPLEXITY_MIGRATION) {
        if (
          schemaObjectExists(db, "table", "tasks") &&
          !db
            .query<{ name: string }, []>("PRAGMA table_info(tasks)")
            .all()
            .some((col) => col.name === "complexity")
        ) {
          db.exec(MIGRATIONS[version]);
        }
      } else if (version === WAVE_MIGRATION) {
        if (
          schemaObjectExists(db, "table", "tasks") &&
          !db
            .query<{ name: string }, []>("PRAGMA table_info(tasks)")
            .all()
            .some((col) => col.name === "wave_id")
        ) {
          db.exec(MIGRATIONS[version]);
        }
      } else if (version === V090_MIGRATION) {
        if (schemaObjectExists(db, "table", "tasks")) {
          const cols = new Set(
            db
              .query<{ name: string }, []>("PRAGMA table_info(tasks)")
              .all()
              .map((col) => col.name),
          );
          if (!cols.has("pr_url")) db.exec("ALTER TABLE tasks ADD COLUMN pr_url TEXT");
          if (!cols.has("final_diff")) db.exec("ALTER TABLE tasks ADD COLUMN final_diff TEXT");
          if (!cols.has("final_commits_json")) db.exec("ALTER TABLE tasks ADD COLUMN final_commits_json TEXT");
          if (!cols.has("worktree_pruned_at")) db.exec("ALTER TABLE tasks ADD COLUMN worktree_pruned_at INTEGER");
          db.exec(`
CREATE TABLE IF NOT EXISTS task_attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('worker', 'judge', 'finalizer')),
  attempt     INTEGER NOT NULL DEFAULT 1,
  model       TEXT,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  verdict     TEXT,
  summary     TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_attempts_task_id ON task_attempts(task_id, id);
`);
        }
      } else {
        db.exec(MIGRATIONS[version]);
      }
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
    apply();
  }
}

// ---------------------------------------------------------------------------
// FTS5 availability, repair on open
// ---------------------------------------------------------------------------

/** The FTS5 tables, in search order (tasks first). */
export const FTS_TABLES = ["tasks_fts", "messages_fts"] as const;
export type FtsTable = (typeof FTS_TABLES)[number];

/** The triggers that keep the FTS5 tables in sync with their content tables. */
export const FTS_TRIGGERS = [
  "messages_fts_ai",
  "messages_fts_ad",
  "messages_fts_au",
  "tasks_fts_ai",
  "tasks_fts_ad",
  "tasks_fts_au",
] as const;

/** Content table behind each FTS5 table. */
const FTS_SOURCE: Record<FtsTable, string> = { messages_fts: "messages", tasks_fts: "tasks" };

/**
 * True when this SQLite build can create FTS5 tables (bun:sqlite always can);
 * decided by actually creating a temporary one.
 */
export function probeFts5(db: Database): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.herald_fts5_probe USING fts5(x)");
    db.exec("DROP TABLE temp.herald_fts5_probe");
    return true;
  } catch {
    return false;
  }
}

function schemaObjectExists(db: Database, type: "table" | "trigger", name: string): boolean {
  return db.query<{ found: number }, [string, string]>("SELECT 1 AS found FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !== null;
}

/** The FTS5 tables whose content table exists; a partial schema (tests) gets only what it can index. */
function indexableTables(db: Database): FtsTable[] {
  return FTS_TABLES.filter((table) => schemaObjectExists(db, "table", FTS_SOURCE[table]));
}

/**
 * True when the FTS5 table(s) exist in the schema — both by default, one
 * `table` when asked (`searchHub` picks its strategy per kind on this).
 */
export function ftsIndexAvailable(db: Database, table?: FtsTable): boolean {
  return (table === undefined ? FTS_TABLES : [table]).every((candidate) => schemaObjectExists(db, "table", candidate));
}

function ftsTriggers(table: FtsTable): string[] {
  return [`${table}_ai`, `${table}_ad`, `${table}_au`];
}

function rebuildFts(db: Database, table: FtsTable): void {
  db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild')`);
}

function createFtsObjects(db: Database): void {
  for (const table of indexableTables(db)) {
    db.exec(FTS_DDL[table]);
    rebuildFts(db, table); // backfill of the rows that existed before the index
  }
}

function dropFts(db: Database, table: FtsTable): void {
  for (const trigger of ftsTriggers(table)) db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
  db.exec(`DROP TABLE IF EXISTS ${table}`);
}

/**
 * True when the index no longer matches its content table: a different number
 * of indexed documents (`<fts>_docsize` has one row per document — a plain
 * `count(*)` on an FTS5 external-content table reads the content table and is
 * useless here) or an indexed rowid the content table no longer has (e.g.
 * rowids renumbered by a VACUUM on `tasks`, which has no INTEGER PRIMARY KEY).
 */
function ftsIndexStale(db: Database, table: FtsTable): boolean {
  const source = FTS_SOURCE[table];
  const indexed = db.query<{ total: number }, []>(`SELECT count(*) AS total FROM ${table}_docsize`).get()?.total ?? -1;
  const total = db.query<{ total: number }, []>(`SELECT count(*) AS total FROM ${source}`).get()?.total ?? 0;
  if (indexed !== total) return true;
  return db.query<{ found: number }, []>(`SELECT 1 AS found FROM ${table}_docsize WHERE rowid NOT IN (SELECT rowid FROM ${source}) LIMIT 1`).get() !== null;
}

/**
 * Structural corruption probe: FTS5's `integrity-check` is issued as an
 * INSERT, so it needs the database's write lock. When another connection
 * holds it the probe is skipped instead of waiting — the open stays
 * read-only in the contended case and the next uncontended open checks.
 * `busy_timeout` is 0 only around the `BEGIN IMMEDIATE` and restored right
 * after it, win or lose, so a contended open never leaves the connection
 * (a daemon lives with it for good) refusing to wait on SQLITE_BUSY.
 */
function ftsIndexCorrupt(db: Database, table: FtsTable): boolean {
  const timeout = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout ?? 5000;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch {
    return false;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
  let corrupt = false;
  try {
    db.exec(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`);
  } catch {
    corrupt = true;
  }
  db.exec("ROLLBACK");
  return corrupt;
}

/**
 * Makes the FTS5 objects whole after the migrations: creates a missing table
 * (with its triggers and a backfill), and rebuilds a table whose index is
 * stale or structurally corrupt. Nothing to do without FTS5, and nothing for
 * a content table the schema does not have. A rebuild that itself fails falls
 * back to dropping and re-creating the table.
 */
export function ensureFtsSchema(db: Database, fts5: boolean): void {
  if (!fts5) return;
  for (const table of indexableTables(db)) {
    const present = schemaObjectExists(db, "table", table);
    if (!present || ftsTriggers(table).some((trigger) => !schemaObjectExists(db, "trigger", trigger))) {
      dropFts(db, table);
      db.exec(FTS_DDL[table]);
      rebuildFts(db, table);
      continue;
    }
    let needsRebuild: boolean;
    try {
      needsRebuild = ftsIndexStale(db, table) || ftsIndexCorrupt(db, table);
    } catch {
      needsRebuild = true;
    }
    if (!needsRebuild) continue;
    try {
      rebuildFts(db, table);
    } catch {
      dropFts(db, table);
      db.exec(FTS_DDL[table]);
      rebuildFts(db, table);
    }
  }
}

// ---------------------------------------------------------------------------
// SQLITE_BUSY safety
// ---------------------------------------------------------------------------

/**
 * True for SQLite's "database is locked" family: SQLITE_BUSY (another
 * connection holds a conflicting lock longer than busy_timeout) and
 * SQLITE_LOCKED (shared-cache table lock). bun:sqlite surfaces the code on
 * the thrown error; the message match is a fallback for other runtimes.
 */
export function isSqliteBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database (?:table )?is locked/i.test(err.message);
}

export interface SqliteRetryOptions {
  /** Retries after the first failure; default 5. */
  retries?: number;
  /** Base backoff in ms, doubled per attempt and jittered; default 50. */
  baseDelayMs?: number;
  /** Injectable sleep (tests pass a recorder); default real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a SQLite statement / transaction, retrying with jittered exponential
 * backoff while it fails with SQLITE_BUSY / SQLITE_LOCKED. The daemon, the CLI
 * (`herald task create`) and `herald cron run` all open the same hub.db, so
 * a writer may legitimately collide with the daemon's poll loop; busy_timeout
 * already covers short locks, this covers the rest. Non-busy errors propagate
 * untouched, and the last busy error is rethrown once `retries` is exhausted.
 */
export async function withSqliteRetry<T>(fn: () => T, options: SqliteRetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 50;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= retries) throw err;
      const backoff = Math.min(baseDelayMs * 2 ** attempt, 2_000);
      await sleep(Math.floor(backoff * (0.5 + Math.random() / 2)));
    }
  }
}

export interface OpenDatabaseOptions {
  /** PRAGMA busy_timeout in ms; default 5000. */
  busyTimeoutMs?: number;
  /** Sync retries (Bun.sleepSync, ≤ 50 ms each) when the pragmas hit SQLITE_BUSY on open. */
  openRetries?: number;
  /** Overrides the FTS5 probe (`probeFts5`); tests pass false to exercise the LIKE search fallback. */
  fts5?: boolean;
}

/**
 * Opens (and creates) the SQLite database, applies pragmas, and runs pending
 * migrations followed by the FTS5 index check (`ensureFtsSchema`). The pragmas
 * and migrations are retried a few times on SQLITE_BUSY so a concurrent writer
 * (another daemon start, the CLI) cannot make `openDatabase` throw
 * spuriously; busy_timeout covers later statements.
 */
export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): Database {
  const db = new Database(dbPath, { create: true });
  const retries = options.openRetries ?? 3;
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec(`PRAGMA journal_mode = WAL;`);
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000};`);
      const fts5 = options.fts5 ?? probeFts5(db);
      runMigrations(db, fts5);
      ensureFtsSchema(db, fts5);
      return db;
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= retries) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
        throw err;
      }
      Bun.sleepSync(50 * (attempt + 1));
    }
  }
}

/** Reads a hub state value by key, or null when the key is absent. */
export function getHubState(db: Database, key: string): string | null {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM hub_state WHERE key = ?").get(key);
  return row ? row.value : null;
}

/** Writes a hub state value; null deletes the row. */
export function setHubState(db: Database, key: string, value: string | null): void {
  if (value === null) {
    db.run("DELETE FROM hub_state WHERE key = ?", [key]);
    return;
  }
  db.run(
    "INSERT INTO hub_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}
