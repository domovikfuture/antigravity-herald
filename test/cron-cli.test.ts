// Task 21 (chat-ops spec §5.1): `herald cron add|remove|pause|resume` — the
// atomic config rewrite through mutateConfig and the best-effort
// `POST /api/cron/reload` (a mocked `io.fetch`; nothing listens on a port).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { runCli, type CliIO } from "../src/cli";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeIO extends CliIO {
  out(): string;
  err(): string;
}

function makeIO(overrides: Partial<CliIO> = {}): FakeIO {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const stream = (chunks: string[]): NodeJS.WriteStream =>
    ({
      write: (chunk: string | Uint8Array): boolean => {
        chunks.push(String(chunk));
        return true;
      },
      columns: 200,
    }) as unknown as NodeJS.WriteStream;
  const io: FakeIO = {
    stdin: process.stdin,
    stdout: stream(outChunks),
    stderr: stream(errChunks),
    env: { HOME: makeTempDir("herald-croncli-home-") },
    isTTY: false,
    uid: typeof process.getuid === "function" ? process.getuid() : 501,
    bunPath: "/fake/bun",
    cliScriptPath: "/fake/herald/src/cli.ts",
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
  };
  Object.assign(io, overrides);
  return io;
}

/** Minimal valid config.json in a temp hub home. */
function writeConfig(home: string, extra: Record<string, unknown> = {}): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, "config.json");
  writeFileSync(path, JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }, null, 2) + "\n");
  return path;
}

function writeToken(home: string, token = "test_daemon_token_123"): void {
  writeFileSync(join(home, "daemon.token"), token, { mode: 0o600 });
}

const DOWN_NOTE = "note: daemon not running — the change applies on its next start";

/** A fetch mock that records calls and answers from `script` (default: 200 { ok, count }). */
function mockFetch(script?: (url: string, init: RequestInit) => Response | Promise<Response> | never): {
  fetch: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init ?? {} });
    if (script !== undefined) return script(url, init ?? {});
    return new Response(JSON.stringify({ ok: true, count: 1, added: ["x"], removed: [], updated: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetch: fakeFetch, calls };
}

describe("runCli cron add", () => {
  test("add --interval 10m --prompt writes the job atomically, prints it as JSON and notes the daemon is down", async () => {
    const home = makeTempDir("herald-croncli1-");
    const configPath = writeConfig(home);
    const io = makeIO();
    const code = await runCli(["--home", home, "cron", "add", "--id", "brief", "--interval", "10m", "--prompt", "Summarize the day"], io);
    expect(code).toBe(0);
    expect(JSON.parse(io.out().trim())).toEqual({ id: "brief", intervalSec: 600, prompt: "Summarize the day" });
    const { config } = loadConfig(home);
    expect(config.cronJobs).toEqual([{ id: "brief", intervalSec: 600, prompt: "Summarize the day" }]);
    // No daemon.token -> the daemon cannot be running: the note, never an error.
    expect(io.err()).toContain(DOWN_NOTE);
    expect(readFileSync(configPath, "utf8").endsWith("\n")).toBe(true);
  });

  test("add with a token but a refused connection prints the same note and exits 0", async () => {
    const home = makeTempDir("herald-croncli2-");
    writeConfig(home);
    writeToken(home);
    const io = makeIO({
      fetch: (async () => {
        throw new TypeError("connection refused");
      }) as unknown as typeof fetch,
    });
    const code = await runCli(["--home", home, "cron", "add", "--id", "a", "--interval", "1h", "--prompt", "p"], io);
    expect(code).toBe(0);
    expect(io.err()).toContain(DOWN_NOTE);
    expect(loadConfig(home).config.cronJobs.map((job) => job.id)).toEqual(["a"]);
  });

  test("add with a running daemon POSTs /api/cron/reload with the bearer token and reports the reload", async () => {
    const home = makeTempDir("herald-croncli3-");
    writeConfig(home);
    writeToken(home, "secret_token_xyz");
    const { fetch, calls } = mockFetch();
    const io = makeIO({ fetch });
    const code = await runCli(["--home", home, "cron", "add", "--id", "a", "--interval", "30s", "--prompt", "p"], io);
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:47310/api/cron/reload");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer secret_token_xyz");
    expect(io.err()).toContain("daemon reloaded (1 job(s))");
    expect(io.err()).not.toContain(DOWN_NOTE);
  });

  test("a reload the daemon rejects (HTTP 400) is a note with the server error, exit 0, the job stays on disk", async () => {
    const home = makeTempDir("herald-croncli4-");
    writeConfig(home);
    writeToken(home);
    const io = makeIO({
      fetch: (async () =>
        new Response(JSON.stringify({ ok: false, error: "Invalid cron configuration" }), { status: 400 })) as unknown as typeof fetch,
    });
    const code = await runCli(["--home", home, "cron", "add", "--id", "a", "--interval", "1d", "--prompt", "p"], io);
    expect(code).toBe(0);
    expect(io.err()).toContain("note: daemon did not reload (HTTP 400: Invalid cron configuration) — the change applies on its next start");
    expect(loadConfig(home).config.cronJobs).toHaveLength(1);
  });

  test("add --cron with --timezone, add --script-command with --deliver/--paused, and --monitor-command", async () => {
    const home = makeTempDir("herald-croncli5-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "add", "--id", "nine", "--cron", "0 9 * * *", "--timezone", "Europe/Berlin", "--prompt", "morning"], io)).toBe(0);
    expect(await runCli(["--home", home, "cron", "add", "--id", "ping", "--interval", "2h", "--script-command", "scripts/ping.sh", "--deliver", "failure", "--paused"], io)).toBe(0);
    expect(await runCli(["--home", home, "cron", "add", "--id", "ci", "--cron", "0 7 * * 1-5", "--monitor-command", "scripts/ci.sh", "--prompt", "diff"], io)).toBe(0);
    const { config } = loadConfig(home);
    expect(config.cronJobs).toEqual([
      { id: "nine", cron: "0 9 * * *", timezone: "Europe/Berlin", prompt: "morning" },
      { id: "ping", intervalSec: 7200, scriptCommand: "scripts/ping.sh", deliver: "failure", paused: true },
      { id: "ci", cron: "0 7 * * 1-5", prompt: "diff", monitorCommand: "scripts/ci.sh" },
    ]);
  });

  test("a rejected add leaves config.json byte-identical, exits 1 and never calls the daemon", async () => {
    const home = makeTempDir("herald-croncli6-");
    const configPath = writeConfig(home, { cronJobs: [{ id: "there", intervalSec: 60, prompt: "x" }] });
    writeToken(home);
    const before = readFileSync(configPath, "utf8");
    const cases: string[][] = [
      ["--id", "there", "--interval", "10m", "--prompt", "dup"], // duplicate id
      ["--id", "Bad_Id", "--interval", "10m", "--prompt", "x"], // id pattern
      ["--id", "ok", "--interval", "10x", "--prompt", "x"], // interval grammar
      ["--id", "ok", "--interval", "0s", "--prompt", "x"],
      ["--id", "ok", "--prompt", "x"], // no schedule
      ["--id", "ok", "--cron", "0 9 * * *", "--interval", "10m", "--prompt", "x"], // two schedules
      ["--id", "ok", "--interval", "10m"], // no body
      ["--id", "ok", "--interval", "10m", "--prompt", "x", "--script-command", "echo"], // two bodies
      ["--id", "ok", "--interval", "10m", "--prompt", "   "], // blank body
      ["--id", "ok", "--interval", "10m", "--prompt", "x", "--deliver", "always"], // deliver without script
      ["--id", "ok", "--interval", "10m", "--script-command", "echo", "--deliver", "sometimes"], // bad mode
      ["--id", "ok", "--interval", "10m", "--timezone", "UTC", "--prompt", "x"], // timezone without cron
      ["--id", "ok", "--cron", "not a cron", "--prompt", "x"], // bad pattern
      ["--interval", "10m", "--prompt", "x"], // missing --id
    ];
    for (const args of cases) {
      const { fetch, calls } = mockFetch();
      const io = makeIO({ fetch });
      const code = await runCli(["--home", home, "cron", "add", ...args], io);
      expect(code).toBe(1);
      expect(io.err()).toContain("error:");
      expect(calls).toHaveLength(0);
      expect(readFileSync(configPath, "utf8")).toBe(before);
    }
  });

  test("--project <slug>: a configured slug round-trips into config.json and `cron list`; an unknown slug is refused with the fix and nothing is written (memory-facts II spec §4.2)", async () => {
    const home = makeTempDir("herald-croncli-proj-");
    const configPath = writeConfig(home, { projects: [{ slug: "demo", paths: ["/tmp/demo"] }] });
    const { fetch, calls } = mockFetch();
    const io = makeIO({ fetch });
    const code = await runCli(
      ["--home", home, "cron", "add", "--id", "brief", "--interval", "10m", "--project", "demo", "--prompt", "Summarize the day"],
      io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(io.out().trim())).toEqual({ id: "brief", intervalSec: 600, project: "demo", prompt: "Summarize the day" });
    const { config } = loadConfig(home);
    expect(config.cronJobs).toEqual([{ id: "brief", intervalSec: 600, project: "demo", prompt: "Summarize the day" }]);

    // `cron list` prints the job as stored, so the project is part of every entry.
    const listIO = makeIO();
    expect(await runCli(["--home", home, "cron", "list"], listIO)).toBe(0);
    expect(JSON.parse(listIO.out().trim())).toEqual([
      {
        job: { id: "brief", intervalSec: 600, project: "demo", prompt: "Summarize the day" },
        state: null,
        kind: "prompt",
        paused: false,
      },
    ]);

    // An unknown slug: refused with the fix, config byte-identical, the daemon never asked.
    const before = readFileSync(configPath, "utf8");
    const callsBefore = calls.length;
    const badIO = makeIO({ fetch });
    const bad = await runCli(
      ["--home", home, "cron", "add", "--id", "ghost-job", "--interval", "10m", "--project", "nope", "--prompt", "x"],
      badIO,
    );
    expect(bad).toBe(1);
    expect(badIO.err()).toContain(
      'job "ghost-job": project "nope" is not configured — herald project add it first, or drop --project',
    );
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(calls).toHaveLength(callsBefore);

    // A blank --project is a shape error, never an empty slug on disk.
    const blankIO = makeIO({ fetch });
    const blank = await runCli(
      ["--home", home, "cron", "add", "--id", "blank", "--interval", "10m", "--project", "  ", "--prompt", "x"],
      blankIO,
    );
    expect(blank).toBe(1);
    expect(blankIO.err()).toContain('job "blank": project must be non-empty when present');
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(calls).toHaveLength(callsBefore);
  });
});

describe("runCli cron remove|pause|resume|list", () => {
  function homeWithJobs(): string {
    const home = makeTempDir("herald-croncli7-");
    writeConfig(home, {
      cronJobs: [
        { id: "a", intervalSec: 60, prompt: "x" },
        { id: "b", cron: "0 9 * * *", scriptCommand: "df -h /", deliver: "failure" },
      ],
    });
    writeToken(home);
    return home;
  }

  test("remove rewrites config.json, prints { removed } and reloads the daemon", async () => {
    const home = homeWithJobs();
    const { fetch, calls } = mockFetch();
    const io = makeIO({ fetch });
    const code = await runCli(["--home", home, "cron", "remove", "a"], io);
    expect(code).toBe(0);
    expect(JSON.parse(io.out().trim())).toEqual({ removed: "a" });
    expect(loadConfig(home).config.cronJobs.map((job) => job.id)).toEqual(["b"]);
    expect(calls).toHaveLength(1);
    expect(io.err()).toContain("daemon reloaded");
  });

  test("remove / pause / resume with an unknown id exit 1, list the configured ids and do not reload", async () => {
    const home = homeWithJobs();
    const before = readFileSync(join(home, "config.json"), "utf8");
    for (const sub of ["remove", "pause", "resume"]) {
      const { fetch, calls } = mockFetch();
      const io = makeIO({ fetch });
      const code = await runCli(["--home", home, "cron", sub, "ghost"], io);
      expect(code).toBe(1);
      expect(io.err()).toContain('unknown cron job "ghost"');
      expect(io.err()).toContain("a, b");
      expect(calls).toHaveLength(0);
      expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
    }
  });

  test("pause sets paused: true, resume sets paused: false; both keep every other key and reload", async () => {
    const home = homeWithJobs();
    const { fetch, calls } = mockFetch();
    const io = makeIO({ fetch });
    expect(await runCli(["--home", home, "cron", "pause", "b"], io)).toBe(0);
    expect(JSON.parse(io.out().trim())).toEqual({ id: "b", paused: true });
    expect(loadConfig(home).config.cronJobs[1]).toEqual({ id: "b", cron: "0 9 * * *", scriptCommand: "df -h /", deliver: "failure", paused: true });
    const resumeIo = makeIO({ fetch });
    expect(await runCli(["--home", home, "cron", "resume", "b"], resumeIo)).toBe(0);
    expect(JSON.parse(resumeIo.out().trim())).toEqual({ id: "b", paused: false });
    expect(loadConfig(home).config.cronJobs[1]).toEqual({ id: "b", cron: "0 9 * * *", scriptCommand: "df -h /", deliver: "failure", paused: false });
    // the untouched job and the rest of the config survive verbatim
    expect(loadConfig(home).config.cronJobs[0]).toEqual({ id: "a", intervalSec: 60, prompt: "x" });
    expect(loadConfig(home).config.wsPort).toBe(47310);
    expect(calls).toHaveLength(2);
  });

  test("cron list marks every entry with its kind and an explicit paused flag", async () => {
    const home = homeWithJobs();
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "list"], io)).toBe(0);
    const rows = JSON.parse(io.out().trim()) as Array<{ job: { id: string }; state: unknown; kind: string; paused: boolean }>;
    expect(rows.map((row) => [row.job.id, row.kind, row.paused, row.state])).toEqual([
      ["a", "prompt", false, null],
      ["b", "script", false, null],
    ]);
  });

  test("unknown keys of a hand-edited config survive a cron add", async () => {
    const home = makeTempDir("herald-croncli8-");
    writeConfig(home, { customKey: { nested: true }, cronJobs: [{ id: "old", intervalSec: 60, prompt: "x", note: "keep me" }] });
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "add", "--id", "new", "--interval", "10m", "--prompt", "p"], io)).toBe(0);
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
    expect(raw.customKey).toEqual({ nested: true });
    expect(raw.cronJobs).toEqual([
      { id: "old", intervalSec: 60, prompt: "x", note: "keep me" },
      { id: "new", intervalSec: 600, prompt: "p" },
    ]);
  });

  test("the unknown-subcommand error lists the whole family", async () => {
    const home = makeTempDir("herald-croncli9-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "bogus"], io)).toBe(1);
    expect(io.err()).toContain("unknown cron subcommand \"bogus\" (expected add|remove|pause|resume|list|run)");
  });
});
