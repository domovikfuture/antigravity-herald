// `herald doctor` — every check is driven through injected effects so the
// whole report is reproducible offline; one test exercises the real ACP
// handshake path against the mock ACP server.

import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkModels,
  checkNetworkGitHub,
  checkNetworkProxy,
  defaultAcpHandshake,
  defaultProbeLocalProxyPorts,
  defaultQuickCheck,
  describeLaunchdState,
  describeSystemdState,
  extractAvailableModelIds,
  fixSkillsPermissions,
  formatDoctorChatSummary,
  formatDoctorReport,
  inspectProxyEnv,
  isGeoBlockErrorText,
  isMacosTccErrorText,
  locateOnPath,
  migrateLegacyBroadRmRfGuardrails,
  runDoctor,
  sanitizeProxyUrl,
  satisfiesMinVersion,
  type DoctorOptions,
  type GitHubProbeResult,
  type LocalProxyListener,
} from "../src/doctor";
import {
  appConfigSchema,
  DESTRUCTIVE_RM_RF_PATTERN,
  LEGACY_BROAD_RM_RF_PATTERN,
  LEGACY_FORCE_PUSH_DENY_PATTERN,
} from "../src/config";
import { runCli, type CliIO } from "../src/cli";
import type { LaunchdServiceState } from "../src/service/launchd";
import type { SystemdServiceState } from "../src/service/systemd";
import { ensureUserDirs } from "../src/config";
import { MEMORY_TEMPLATES, PROJECT_MEMORY_TEMPLATE } from "../src/memory";
import { saveProposal } from "../src/skills/apply";
import { openDatabase } from "../src/db";
import { createTask } from "../src/kanban/state";

const tempDirs: string[] = [];
// Deliberately not token-shaped (the hygiene test forbids real-looking tokens in tracked files).
const TOKEN = "123456789:FAKE_TELEGRAM_TOKEN_FOR_TESTS";
const DAEMON_TOKEN = "tok_doctor_secret_456";

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHome(config: Record<string, unknown> | null = {}, envFile: string | null = null): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-doctor-"));
  tempDirs.push(dir);
  ensureUserDirs(dir);
  if (config !== null) {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ profile: "test", wsPort: 47377, projects: [{ slug: "demo", paths: [dir] }], ...config }),
    );
  }
  if (envFile !== null) {
    writeFileSync(join(dir, ".env"), envFile, { mode: 0o600 });
  }
  return dir;
}

function launchdState(overrides: Partial<LaunchdServiceState> = {}): LaunchdServiceState {
  return {
    installed: true,
    loaded: true,
    running: true,
    pid: 4321,
    lastExitCode: 0,
    plistPath: "/Users/someone/Library/LaunchAgents/com.herald.test.plist",
    print: { code: 0, stdout: "\tstate = running\n\tpid = 4321\n", stderr: "" },
    ...overrides,
  };
}

function baseOptions(home: string, overrides: Partial<DoctorOptions> = {}): DoctorOptions {
  return {
    homeDir: home,
    env: { HOME: home, PATH: "/fake/bin" },
    platform: "darwin",
    bunVersion: "1.4.0",
    node24BinDir: "/fake/nvm/v24.22.2/bin",
    locateAgy: () => "/fake/bin/agy",
    runAcpHandshake: async () => ({
      ok: true,
      loadSession: true,
      systemPromptAppend: true,
      models: {
        availableModels: [
          { modelId: "gemini-4-hydrogen-low" },
          { modelId: "gemini-4-hydrogen-medium" },
          { modelId: "gemini-4-hydrogen-high" },
        ],
      },
    }),
    telegramGetMe: async () => ({ ok: true, id: 42, username: "hub_bot" }),
    readLaunchdState: async () => launchdState(),
    quickCheck: () => ({ ok: true, detail: "quick_check: ok; schema version 3" }),
    ...overrides,
  };
}

function byId(result: Awaited<ReturnType<typeof runDoctor>>, id: string) {
  const check = result.checks.find((candidate) => candidate.id === id);
  if (check === undefined) throw new Error(`check ${id} missing`);
  return check;
}

describe("pure helpers", () => {
  test("satisfiesMinVersion compares numerically and rejects garbage", () => {
    expect(satisfiesMinVersion("1.4.0", "1.4.0")).toBe(true);
    expect(satisfiesMinVersion("v1.4.10", "1.4.0")).toBe(true);
    expect(satisfiesMinVersion("1.4.0-bun", "1.4.0")).toBe(true);
    expect(satisfiesMinVersion("1.3.9", "1.4.0")).toBe(false);
    expect(satisfiesMinVersion("0.5", "1.4.0")).toBe(false);
    expect(satisfiesMinVersion("canary", "1.4.0")).toBe(false);
  });

  test("locateOnPath finds an executable file inside PATH entries only", () => {
    const bin = mkdtempSync(join(tmpdir(), "herald-doctor-bin-"));
    tempDirs.push(bin);
    writeFileSync(join(bin, "agy"), "#!/bin/sh\n");
    writeFileSync(join(bin, "not-agy"), "");
    expect(locateOnPath("agy", { PATH: `/missing:${bin}` })).toBe(join(bin, "agy"));
    expect(locateOnPath("missing", { PATH: bin })).toBeNull();
    expect(locateOnPath("agy", {})).toBeNull();
  });

  test("describeLaunchdState maps every service state", () => {
    expect(describeLaunchdState(launchdState({ installed: false }))).toMatchObject({ status: "warn", state: "not-installed" });
    expect(describeLaunchdState(launchdState({ loaded: false }))).toMatchObject({ status: "warn", state: "stopped" });
    expect(describeLaunchdState(launchdState())).toMatchObject({ status: "ok", state: "running" });
    expect(describeLaunchdState(launchdState({ running: false, lastExitCode: 1 }))).toMatchObject({
      status: "fail",
      state: "loaded-not-running",
      summary: expect.stringContaining("last exit code 1"),
    });
  });
});

describe("runDoctor", () => {
  test("healthy install: sixteen checks in a fixed order, all ok, no secrets in the report", async () => {
    const home = makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    writeFileSync(join(home, "daemon.token"), DAEMON_TOKEN, { mode: 0o600 });
    const db = openDatabase(join(home, "hub.db"));
    createTask(db, { title: "t", projectSlug: "demo", workflow: "single-pass" });
    db.close();
    const seen: string[] = [];
    const result = await runDoctor(
      baseOptions(home, {
        readLaunchdState: async (opts) => {
          seen.push(`${opts.profile}:${opts.osHomeDir}:${opts.secretValues.join("|")}`);
          return launchdState();
        },
      }),
    );
    expect(result.checks.map((check) => check.id)).toEqual([
      "bun",
      "node24",
      "agy-binary",
      "agy-acp",
      "config",
      "guardrails",
      "projects",
      "macos-tcc",
      "cron",
      "env-perms",
      "hooks",
      "memory",
      "skills",
      "curator",
      "telegram",
      "sqlite",
      "launchd",
      "mcp",
      "voice",
      "models",
    ]);
    for (const check of result.checks) {
      if (check.id === "voice") {
        expect(check.status).toBe("warn");
        expect(check.fix).toBeDefined();
        continue;
      }
      expect([check.status, check.id]).toEqual(["ok", check.id]);
      expect(check.fix).toBeUndefined();
    }
    expect(result.ok).toBe(true);
    expect(seen).toEqual([`test:${home}:${TOKEN}|${DAEMON_TOKEN}`]);
    expect(byId(result, "telegram").summary).toContain("@hub_bot (id 42)");
    expect(byId(result, "launchd").summary).toContain("pid 4321");
    expect(byId(result, "sqlite").summary).toContain("integrity OK");
    expect(byId(result, "mcp").summary).toBe("no MCP servers configured");
    const text = formatDoctorReport(result);
    expect(text).toContain("herald doctor — no blocking issues");
    expect(text).toContain("[ok  ] Bun runtime: Bun 1.4.0");
    expect(text).toContain("20 check(s): 19 ok, 1 warning(s), 0 failed, 0 skipped");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(DAEMON_TOKEN);
  });

  test("toolchain failures: old Bun, no Node 24, missing agy (handshake skipped, not attempted)", async () => {
    const home = makeHome();
    let handshakes = 0;
    const result = await runDoctor(
      baseOptions(home, {
        bunVersion: "1.3.4",
        node24BinDir: null,
        locateAgy: () => null,
        runAcpHandshake: async () => {
          handshakes += 1;
          return { ok: true };
        },
      }),
    );
    expect(byId(result, "bun").status).toBe("fail");
    expect(byId(result, "bun").fix).toContain("bun upgrade");
    expect(byId(result, "node24").status).toBe("fail");
    expect(byId(result, "node24").fix).toContain("nvm install 24");
    expect(byId(result, "agy-binary").status).toBe("fail");
    expect(byId(result, "agy-binary").fix).toContain("which agy");
    expect(byId(result, "agy-acp").status).toBe("skip");
    expect(handshakes).toBe(0);
    expect(result.ok).toBe(false);
  });

  test("handshake failure reports a redacted error + stderr tail and an actionable fix", async () => {
    const home = makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({ ok: false, error: "initialize timed out", stderrTail: `spawn failed env TOKEN=${TOKEN}` }),
      }),
    );
    const check = byId(result, "agy-acp");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("error: initialize timed out");
    expect(check.detail).toContain("[REDACTED]");
    expect(check.detail).not.toContain(TOKEN);
    expect(check.fix).toContain("agy acp --stdio");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.ok).toBe(false);
  });

  test("a throwing handshake effect becomes a fail instead of aborting the report", async () => {
    const home = makeHome();
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    );
    expect(result.checks).toHaveLength(20);
    expect(byId(result, "agy-acp").status).toBe("fail");
    expect(byId(result, "agy-acp").detail).toContain("ECONNREFUSED");
  });

  test("Telegram: token rejected -> fail, unreachable -> warn, no token -> skip; token never printed", async () => {
    const rejected = await runDoctor(
      baseOptions(makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`), {
        telegramGetMe: async () => ({ ok: false, unauthorized: true, error: "HTTP 401" }),
      }),
    );
    expect(byId(rejected, "telegram").status).toBe("fail");
    expect(byId(rejected, "telegram").summary).toContain("HTTP 401");
    expect(byId(rejected, "telegram").fix).toContain("@BotFather");
    expect(rejected.ok).toBe(false);

    const unreachable = await runDoctor(
      baseOptions(makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`), {
        telegramGetMe: async () => ({ ok: false, unauthorized: false, error: "api.telegram.org unreachable (TypeError)" }),
      }),
    );
    expect(byId(unreachable, "telegram").status).toBe("warn");
    expect(unreachable.ok).toBe(true);

    const none = await runDoctor(baseOptions(makeHome()));
    expect(byId(none, "telegram").status).toBe("skip");
    expect(byId(none, "telegram").summary).toContain("TELEGRAM_BOT_TOKEN not set");

    for (const result of [rejected, unreachable, none]) {
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
  });

  test("invalid config.json -> config fail with the Zod message, projects skipped, daemon still assessed; .env secrets still redacted", async () => {
    const home = mkdtempSync(join(tmpdir(), "herald-doctor-"));
    tempDirs.push(home);
    ensureUserDirs(home);
    writeFileSync(join(home, "config.json"), "{ not json");
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({ ok: false, error: "spawn failed", stderrTail: `env TOKEN=${TOKEN}` }),
      }),
    );
    expect(byId(result, "config").status).toBe("fail");
    expect(byId(result, "config").fix).toContain("herald init");
    expect(byId(result, "projects").status).toBe("skip");
    expect(byId(result, "telegram").status).toBe("ok"); // token still read from .env despite broken config.json
    expect(byId(result, "telegram").summary).toContain("@hub_bot");
    expect(byId(result, "agy-acp").detail).toContain("[REDACTED]");
    expect(byId(result, "launchd").status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.ok).toBe(false);
  });

  test("projects: empty list -> FAIL (the daemon refuses to start) with the project add hint; missing path -> warn naming it", async () => {
    const empty = await runDoctor(baseOptions(makeHome({ projects: [] })));
    expect(byId(empty, "projects").status).toBe("fail");
    expect(byId(empty, "projects").summary).toContain("refuses to start");
    expect(byId(empty, "projects").fix).toContain("herald project add <slug> --path <repo-dir>");
    expect(empty.ok).toBe(false);

    const missingPath = join(tmpdir(), "herald-doctor-does-not-exist");
    const missing = await runDoctor(baseOptions(makeHome({ projects: [{ slug: "ghost", paths: [missingPath] }] })));
    expect(byId(missing, "projects").status).toBe("warn");
    expect(byId(missing, "projects").detail).toContain(`ghost: ${missingPath}`);
    expect(missing.ok).toBe(true);
  });

  test("cron jobs: a job whose project is not configured warns with the drop --project / project add fix; configured or no project is ok; invalid config skips (memory-facts II spec §4.2)", async () => {
    // No cron jobs at all: ok, no fix.
    const none = await runDoctor(baseOptions(makeHome({})));
    expect(byId(none, "cron")).toEqual({ id: "cron", label: "cron jobs", status: "ok", summary: "no cron jobs" });

    // A job naming a configured project and one without a project: ok, both listed.
    const healthy = await runDoctor(
      baseOptions(
        makeHome({
          cronJobs: [
            { id: "brief", intervalSec: 60, project: "demo", prompt: "ping" },
            { id: "plain", intervalSec: 60, prompt: "ping" },
          ],
        }),
      ),
    );
    expect(byId(healthy, "cron").status).toBe("ok");
    expect(byId(healthy, "cron").summary).toBe("2 job(s), every project they name is configured");
    expect(byId(healthy, "cron").detail).toBe('brief -> prompt, project "demo"\nplain -> prompt');
    expect(byId(healthy, "cron").fix).toBeUndefined();

    // A project removed after the job was created: warn, the job named, the fix says both ways out.
    const stale = await runDoctor(
      baseOptions(
        makeHome({
          cronJobs: [
            { id: "brief", intervalSec: 60, project: "demo", prompt: "ping" },
            { id: "old", cron: "0 9 * * *", project: "gone", prompt: "ping" },
            { id: "legacy", intervalSec: 60, project: "removed-too", scriptCommand: "df -h /" },
          ],
        }),
      ),
    );
    expect(byId(stale, "cron").status).toBe("warn");
    expect(byId(stale, "cron").summary).toBe(
      "3 job(s), 2 with a project that is not configured (they still run, without their facts)",
    );
    expect(byId(stale, "cron").detail).toBe('old -> prompt, project "gone"\nlegacy -> script, project "removed-too"');
    expect(byId(stale, "cron").fix).toBe(
      "Drop --project from a job (remove its \"project\" key in config.json, or `herald cron remove <id>` and add it again without --project) or add the project: `herald project add <slug> --path <repo-dir>`.",
    );
    expect(stale.ok).toBe(true);
    const text = formatDoctorReport(stale);
    expect(text).toContain("[WARN] cron jobs: 3 job(s), 2 with a project that is not configured");
    expect(text).toContain("fix: Drop --project from a job");

    // Invalid config.json: the check is skipped like `projects`.
    const broken = makeHome();
    writeFileSync(join(broken, "config.json"), "{ broken");
    expect(byId(await runDoctor(baseOptions(broken)), "cron")).toEqual({
      id: "cron",
      label: "cron jobs",
      status: "skip",
      summary: "skipped: config.json invalid",
    });
  });

  test("private files: group/other-readable .env fails with a chmod hint; missing daemon.token warns", async () => {
    const home = makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    chmodSync(join(home, ".env"), 0o644);
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "env-perms");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain(".env: mode 0644");
    expect(check.detail).toContain("daemon.token: mode 0600");
    expect(check.fix).toContain(`chmod 600 ${join(home, ".env")}`);
    expect(result.ok).toBe(false);

    const tokenless = makeHome({}, "X=1\n");
    rmSync(join(tokenless, "daemon.token"));
    const warned = await runDoctor(baseOptions(tokenless));
    expect(byId(warned, "env-perms").status).toBe("warn");
    expect(byId(warned, "env-perms").detail).toContain("daemon.token: absent");
    expect(byId(warned, "env-perms").fix).toContain("herald init");

    const good = await runDoctor(baseOptions(makeHome({}, "X=1\n")));
    expect(byId(good, "env-perms").status).toBe("ok");
    expect(byId(good, "env-perms").detail).toContain(".env: mode 0600");
  });

  test("persona and memory files: comments-only templates are ok, an over-limit file warns with the numbers and the fix", async () => {
    // makeHome runs ensureUserDirs and writes no memory files: all absent -> ok.
    const bare = byId(await runDoctor(baseOptions(makeHome())), "memory");
    expect(bare.status).toBe("ok");
    expect(bare.summary).toBe("0 of 3 memory file(s) present, all within their limits");
    expect(bare.detail).toContain("soul.md: absent");

    const home = makeHome();
    writeFileSync(join(home, "soul.md"), MEMORY_TEMPLATES.soul);
    writeFileSync(join(home, "user.md"), `<!-- profile -->\n- Prefers short answers\n`);
    // 2600 chars after comments against the 2500 default: truncated at injection.
    writeFileSync(join(home, "memory.md"), `- ${"x".repeat(2600)}\n`);
    const result = await runDoctor(baseOptions(home));
    const memory = byId(result, "memory");
    expect(memory.status).toBe("warn");
    expect(memory.summary).toBe("1 memory file(s) need attention (unreadable or over their limit)");
    expect(memory.detail).toContain("soul.md: comments only — nothing is injected");
    expect(memory.detail).toContain("user.md: 23/2500 chars (memory.userMaxChars)");
    expect(memory.detail).toContain("memory.md is 2602 chars after comments, over its limit of 2500 (memory.memoryMaxChars)");
    expect(memory.detail).toContain("the prompts get only the first 2500");
    expect(memory.fix).toContain('herald memory show --file memory, then memory remove "<substring>"');
    expect(result.ok).toBe(true); // a warning, not a failure
  });

  test("persona and memory files: an unreadable entry (a directory named soul.md) warns with a fix instead of saying comments-only", async () => {
    const home = makeHome();
    mkdirSync(join(home, "soul.md"));
    const result = await runDoctor(baseOptions(home));
    const memory = byId(result, "memory");
    expect(memory.status).toBe("warn");
    expect(memory.summary).toBe("1 memory file(s) need attention (unreadable or over their limit)");
    expect(memory.detail).toContain("soul.md: unreadable (check its permissions) — nothing is injected");
    expect(memory.detail).not.toContain("soul.md: comments only");
    expect(memory.fix).toBe("chmod 600 soul.md");
    expect(result.ok).toBe(true); // still a warning, not a failure
  });

  test("project facts files: listed when present, comments-only is fine, absent adds no line; unreadable and over-limit files warn with a --project fix", async () => {
    // A configured project without a facts file adds no line: byte-identical to a home without project facts.
    const bare = byId(await runDoctor(baseOptions(makeHome())), "memory");
    expect(bare.summary).toBe("0 of 3 memory file(s) present, all within their limits");
    expect(bare.detail).not.toContain("projects/");

    const repo = mkdtempSync(join(tmpdir(), "herald-doctor-repo-"));
    tempDirs.push(repo);
    const home = makeHome({ projects: [{ slug: "demo", paths: [repo] }, { slug: "web", paths: [repo] }] });
    for (const slug of ["demo", "web"]) mkdirSync(join(home, "projects", slug), { recursive: true });
    writeFileSync(join(home, "projects", "demo", "memory.md"), `<!-- demo -->\n- Release is bun release\n`);
    writeFileSync(join(home, "projects", "web", "memory.md"), PROJECT_MEMORY_TEMPLATE);
    const fine = byId(await runDoctor(baseOptions(home)), "memory");
    expect(fine.status).toBe("ok");
    expect(fine.summary).toBe("0 of 3 memory file(s) present, all within their limits; 2 project fact file(s) within their limits");
    expect(fine.detail).toContain("projects/demo/memory.md: 24/1500 chars (memory.projectMaxChars)");
    expect(fine.detail).toContain("projects/web/memory.md: comments only — nothing is injected");
    expect(fine.detail).not.toContain("projects/demo/memory.md: absent");
    expect(fine.fix).toBeUndefined();

    // Over the limit: the numbers and a fix that names --project <slug>.
    const tight = makeHome({ projects: [{ slug: "demo", paths: [repo] }], memory: { projectMaxChars: 10 } });
    mkdirSync(join(tight, "projects", "demo"), { recursive: true });
    writeFileSync(join(tight, "projects", "demo", "memory.md"), `- ${"x".repeat(20)}\n`);
    const over = byId(await runDoctor(baseOptions(tight)), "memory");
    expect(over.status).toBe("warn");
    expect(over.summary).toBe("1 memory file(s) need attention (unreadable or over their limit)");
    expect(over.detail).toContain(
      'projects/demo/memory.md is 22 chars after comments, over its limit of 10 (memory.projectMaxChars); the worker and judge prompts get only the first 10 — run "herald memory show --project demo" and shorten it',
    );
    expect(over.fix).toBe('shorten projects/demo/memory.md: herald memory show --project demo, then memory remove "<substring>" --project demo');

    // Unreadable (a directory with the file's name): nothing is injected, a chmod fix.
    const blind = makeHome({ projects: [{ slug: "demo", paths: [repo] }, { slug: "web", paths: [repo] }] });
    mkdirSync(join(blind, "projects", "web"), { recursive: true });
    mkdirSync(join(blind, "projects", "web", "memory.md"));
    const unreadable = byId(await runDoctor(baseOptions(blind)), "memory");
    expect(unreadable.status).toBe("warn");
    expect(unreadable.detail).toContain("projects/web/memory.md: unreadable (check its permissions) — nothing is injected");
    expect(unreadable.fix).toBe("chmod 600 projects/web/memory.md");
  });

  // Task 30: a file at ≥ 90 % of its limit warns before `add` starts refusing (memory-facts spec §3.2).
  test("persona and memory files: a file at ≥ 90 % of its limit warns with the consolidate fix, soul.md with a shorten fix; below 90 % is silent", async () => {
    const home = makeHome({ memory: { soulMaxChars: 100, userMaxChars: 100, memoryMaxChars: 100 } });
    writeFileSync(join(home, "user.md"), `- ${"u".repeat(87)}\n`); // 89 chars: below the threshold
    const quiet = byId(await runDoctor(baseOptions(home)), "memory");
    expect(quiet.status).toBe("ok");
    expect(quiet.summary).toBe("1 of 3 memory file(s) present, all within their limits");
    expect(quiet.detail).toContain("user.md: 89/100 chars (memory.userMaxChars)");
    expect(quiet.fix).toBeUndefined();

    writeFileSync(join(home, "user.md"), `- ${"u".repeat(88)}\n`); // exactly 90 chars: at 90 %
    writeFileSync(join(home, "memory.md"), `- ${"m".repeat(95)}\n`); // 97 chars: 97 %
    writeFileSync(join(home, "soul.md"), "S".repeat(100)); // persona prose at 100 % of a limit it is still within
    const memory = byId(await runDoctor(baseOptions(home)), "memory");
    expect(memory.status).toBe("warn");
    expect(memory.summary).toBe("3 of 3 memory file(s) present, all within their limits; 3 near their limit (at least 90 %)");
    expect(memory.detail).toContain(
      'user.md is at 90/100 chars (90 % of memory.userMaxChars); run "herald memory consolidate --to user" before it fills up',
    );
    expect(memory.detail).toContain(
      'memory.md is at 97/100 chars (97 % of memory.memoryMaxChars); run "herald memory consolidate --to memory" before it fills up',
    );
    expect(memory.detail).toContain(
      "soul.md is at 100/100 chars (100 % of memory.soulMaxChars); it is persona prose, not entries — shorten it by hand before it fills up",
    );
    expect(memory.detail).not.toContain("consolidate --to soul");
    expect(memory.detail).not.toContain("user.md: 90/100");
    // Files in soul → user → memory order; soul.md's fix is manual, the entry files name consolidate.
    expect(memory.fix).toBe('shorten soul.md: herald memory show --file soul; run "herald memory consolidate --to user"; run "herald memory consolidate --to memory"');
  });

  test("persona and memory files: a near-limit file next to an over-limit one keeps both warnings and the need-attention summary", async () => {
    const home = makeHome({ memory: { userMaxChars: 100, memoryMaxChars: 100 } });
    writeFileSync(join(home, "user.md"), `- ${"u".repeat(88)}\n`); // 90 chars: near
    writeFileSync(join(home, "memory.md"), `- ${"m".repeat(120)}\n`); // 122 chars: over
    const memory = byId(await runDoctor(baseOptions(home)), "memory");
    expect(memory.status).toBe("warn");
    expect(memory.summary).toBe("1 memory file(s) need attention (unreadable or over their limit); 1 near its limit (at least 90 %)");
    expect(memory.detail).toContain("memory.md is 122 chars after comments, over its limit of 100");
    expect(memory.detail).toContain('user.md is at 90/100 chars (90 % of memory.userMaxChars); run "herald memory consolidate --to user"');
    // Files in soul → user → memory order, whatever their state.
    expect(memory.fix).toBe('run "herald memory consolidate --to user"; shorten memory.md: herald memory show --file memory, then memory remove "<substring>"');
  });

  test("project facts files: a project file at ≥ 90 % of its limit warns with a --project consolidate fix", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-doctor-repo-"));
    tempDirs.push(repo);
    const home = makeHome({ projects: [{ slug: "demo", paths: [repo] }], memory: { projectMaxChars: 100 } });
    mkdirSync(join(home, "projects", "demo"), { recursive: true });
    writeFileSync(join(home, "projects", "demo", "memory.md"), `- ${"x".repeat(90)}\n`); // 92 chars
    const memory = byId(await runDoctor(baseOptions(home)), "memory");
    expect(memory.status).toBe("warn");
    expect(memory.summary).toBe(
      "0 of 3 memory file(s) present, all within their limits; 1 project fact file(s) within their limits; 1 near its limit (at least 90 %)",
    );
    expect(memory.detail).toContain(
      'projects/demo/memory.md is at 92/100 chars (92 % of memory.projectMaxChars); run "herald memory consolidate --project demo" before it fills up',
    );
    expect(memory.detail).not.toContain("projects/demo/memory.md: 92/100");
    expect(memory.fix).toBe('run "herald memory consolidate --project demo"');
  });

  test("event hooks: empty hooks/ is ok; non-executable, loose and mis-named files warn with fixes; a missing dir skips; disabled skips", async () => {
    // makeHome runs ensureUserDirs, so hooks/ exists and is empty.
    const empty = byId(await runDoctor(baseOptions(makeHome())), "hooks");
    expect(empty.status).toBe("ok");
    expect(empty.summary).toBe("0 hook file(s) ready");
    expect(empty.detail).toContain("hooks/ is empty");

    const home = makeHome();
    const hooksDir = join(home, "hooks");
    writeFileSync(join(hooksDir, "task_finished.sh"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(hooksDir, "task_finished.sh"), 0o755);
    writeFileSync(join(hooksDir, "task_started.sh"), "#!/bin/sh\n");
    chmodSync(join(hooksDir, "task_started.sh"), 0o644);
    writeFileSync(join(hooksDir, "daemon_started"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(hooksDir, "daemon_started"), 0o775);
    writeFileSync(join(hooksDir, "notes.txt"), "not a hook\n", { mode: 0o755 });
    mkdirSync(join(hooksDir, "approval_needed"));
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "hooks");
    expect(check.status).toBe("warn");
    expect(check.summary).toBe("4 hook file(s) need attention");
    expect(check.detail).toContain("task_finished.sh: ok (fires on task_finished)");
    expect(check.detail).toContain("task_started.sh: not executable — skipped by the daemon");
    expect(check.detail).toContain("daemon_started: writable by group/others — skipped by the daemon");
    expect(check.detail).toContain("notes.txt: never runs — not named after a known event");
    expect(check.detail).toContain("approval_needed: not a regular file");
    expect(check.fix).toContain(`chmod +x ${join(hooksDir, "task_started.sh")}`);
    expect(check.fix).toContain(`chmod go-w ${join(hooksDir, "daemon_started")}`);
    expect(check.fix).toContain(`rename ${join(hooksDir, "notes.txt")} to <event> or <event>.<ext>`);
    expect(result.ok).toBe(true);

    const foreign = makeHome();
    writeFileSync(join(foreign, "hooks", "task_finished.sh"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(foreign, "hooks", "task_finished.sh"), 0o755);
    // The uid cannot be changed without root: assert the hint text through the
    // problem table instead (ownership itself is covered in test/hooks.test.ts).
    const owned = byId(await runDoctor(baseOptions(foreign)), "hooks");
    expect(owned.status).toBe("ok");
    expect(owned.detail).toContain("task_finished.sh: ok (fires on task_finished)");

    const absent = makeHome();
    rmSync(join(absent, "hooks"), { recursive: true });
    const skipped = byId(await runDoctor(baseOptions(absent)), "hooks");
    expect(skipped.status).toBe("skip");
    expect(skipped.summary).toContain("hooks/ absent");

    const disabledHome = makeHome({ hooks: { enabled: false } });
    writeFileSync(join(disabledHome, "hooks", "task_finished.sh"), "#!/bin/sh\n", { mode: 0o644 });
    const disabled = byId(await runDoctor(baseOptions(disabledHome)), "hooks");
    expect(disabled.status).toBe("skip");
    expect(disabled.summary).toBe("event hooks are disabled in config.json (hooks.enabled: false)");
    // Problems are still spelled out while disabled.
    expect(disabled.fix).toContain(`chmod +x ${join(disabledHome, "hooks", "task_finished.sh")}`);
  });

  test("sqlite: absent hub.db is fine (and stays absent), a real one passes defaultQuickCheck, a corrupt one fails", async () => {
    const absentHome = makeHome();
    const absent = await runDoctor(baseOptions(absentHome, { quickCheck: undefined }));
    expect(byId(absent, "sqlite").status).toBe("ok");
    expect(byId(absent, "sqlite").summary).toContain("not created yet");
    expect(readFileSync(join(absentHome, "config.json")).length).toBeGreaterThan(0); // home untouched otherwise

    const home = makeHome();
    const db = openDatabase(join(home, "hub.db"));
    createTask(db, { title: "t", projectSlug: "demo", workflow: "single-pass" });
    db.close();
    expect(defaultQuickCheck(join(home, "hub.db")).ok).toBe(true);
    const real = await runDoctor(baseOptions(home, { quickCheck: undefined }));
    expect(byId(real, "sqlite").status).toBe("ok");
    expect(byId(real, "sqlite").detail).toContain("quick_check: ok");

    const corruptHome = makeHome();
    writeFileSync(join(corruptHome, "hub.db"), "this is not a sqlite file at all");
    const corrupt = await runDoctor(baseOptions(corruptHome, { quickCheck: undefined }));
    expect(byId(corrupt, "sqlite").status).toBe("fail");
    expect(byId(corrupt, "sqlite").fix).toContain("herald service stop");
    expect(corrupt.ok).toBe(false);
  });

  test("launchd: skip off macOS; warn when not installed or stopped; fail when loaded but not running", async () => {
    // Off macOS the launchd row is gone: Linux gets the systemd check instead (below).
    const linux = await runDoctor(baseOptions(makeHome(), { platform: "linux" }));
    expect(linux.checks.some((check) => check.id === "launchd")).toBe(false);

    const notInstalled = await runDoctor(baseOptions(makeHome(), { readLaunchdState: async () => launchdState({ installed: false, loaded: false, running: false, pid: null }) }));
    expect(byId(notInstalled, "launchd").status).toBe("warn");
    expect(byId(notInstalled, "launchd").fix).toContain("herald service install");
    expect(notInstalled.ok).toBe(true);

    const stopped = await runDoctor(baseOptions(makeHome(), { readLaunchdState: async () => launchdState({ loaded: false, running: false, pid: null }) }));
    expect(byId(stopped, "launchd").status).toBe("warn");
    expect(byId(stopped, "launchd").summary).toContain("installed but stopped");
    expect(byId(stopped, "launchd").fix).toContain("herald service start");

    const crashed = await runDoctor(
      baseOptions(makeHome(), { readLaunchdState: async () => launchdState({ running: false, pid: null, lastExitCode: 1, print: { code: 0, stdout: "\tlast exit code = 1\n", stderr: "" } }) }),
    );
    expect(byId(crashed, "launchd").status).toBe("fail");
    expect(byId(crashed, "launchd").fix).toContain("herald logs");
    expect(crashed.ok).toBe(false);

    const broken = await runDoctor(baseOptions(makeHome(), { readLaunchdState: async () => { throw new Error("launchctl: Command failed"); } }));
    expect(byId(broken, "launchd").status).toBe("warn");
    expect(byId(broken, "launchd").summary).toContain("launchctl query failed");
  });

  test("launchd detail carries launchctl stderr but never a secret", async () => {
    const home = makeHome();
    writeFileSync(join(home, "daemon.token"), DAEMON_TOKEN, { mode: 0o600 });
    const result = await runDoctor(
      baseOptions(home, {
        readLaunchdState: async () => launchdState({ print: { code: 0, stdout: "", stderr: `could not read ${DAEMON_TOKEN}` } }),
      }),
    );
    expect(byId(result, "launchd").detail).toContain(`launchctl: could not read [REDACTED]`);
    expect(JSON.stringify(result)).not.toContain(DAEMON_TOKEN);
  });

  test("default handshake path against the mock ACP server (initialize + session/new + close) extracts mcpCapabilities", async () => {
    const home = makeHome();
    const handshake = await defaultAcpHandshake({
      cwd: home,
      secretValues: [],
      command: [process.execPath, "run", join(import.meta.dir, "fixtures", "mock-acp-server.ts")],
    });
    expect(handshake.ok).toBe(true);
    expect(handshake.mcpCapabilities).toEqual({ http: true });

    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: undefined,
        acpCommand: [process.execPath, "run", join(import.meta.dir, "fixtures", "mock-acp-server.ts")],
      }),
    );
    const check = byId(result, "agy-acp");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("initialize + session/new succeeded");
    expect(check.detail).toContain("loadSession:");
  });

  test("formatDoctorReport marks warn/fail/skip and counts them", async () => {
    const home = makeHome({}, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    const result = await runDoctor(
      baseOptions(home, {
        readLaunchdState: async () => launchdState({ installed: false, loaded: false, running: false, pid: null }),
        telegramGetMe: async () => ({ ok: false, unauthorized: true, error: "HTTP 401" }),
        locateAgy: () => null,
      }),
    );
    const text = formatDoctorReport(result);
    expect(text).toContain("herald doctor — problems found");
    expect(text).toMatch(/\[WARN\] launchd service: launchd agent not installed/);
    expect(text).toMatch(/\[FAIL\] agy CLI: /);
    expect(text).toMatch(/\[skip\] agy acp handshake: skipped/);
    expect(text).toMatch(/20 check\(s\): 14 ok, 2 warning\(s\), 2 failed, 2 skipped/);
    expect(text).toMatch(/fix: Run `herald service install`/);
  });

  // ---- systemd check (Task 46): on Linux it replaces the launchd check ----

  function systemdState(overrides: Partial<SystemdServiceState> = {}): SystemdServiceState {
    return {
      state: "running",
      installed: true,
      loaded: true,
      running: true,
      pid: 4321,
      enabled: true,
      activeState: "active",
      unit: "herald.test.service",
      unitPath: "/home/someone/.config/systemd/user/herald.test.service",
      isEnabled: { code: 0, stdout: "enabled\n", stderr: "" },
      isActive: { code: 0, stdout: "active\n", stderr: "" },
      ...overrides,
    };
  }

  test("describeSystemdState maps the four states with the launchd wording", () => {
    expect(describeSystemdState(systemdState({ installed: false, loaded: false, running: false, pid: null, state: "not-installed", activeState: "inactive" }))).toMatchObject({
      status: "warn",
      state: "not-installed",
    });
    expect(describeSystemdState(systemdState({ loaded: false, running: false, pid: null, enabled: false, state: "stopped", activeState: "inactive" }))).toMatchObject({
      status: "warn",
      state: "stopped",
    });
    expect(describeSystemdState(systemdState())).toMatchObject({ status: "ok", state: "running" });
    expect(describeSystemdState(systemdState({ running: false, pid: null, state: "loaded-not-running", activeState: "failed" }))).toMatchObject({
      status: "fail",
      state: "loaded-not-running",
    });
  });

  test("on Linux the systemd check replaces the launchd check and reads the injected state", async () => {
    const home = makeHome();
    let seen: { profile: string; osHomeDir: string; env: Record<string, string | undefined> } | null = null;
    const result = await runDoctor(
      baseOptions(home, {
        platform: "linux",
        readSystemdState: async (opts) => {
          seen = opts;
          return systemdState();
        },
      }),
    );
    expect(result.checks.map((check) => check.id)).toEqual([
      "bun",
      "node24",
      "agy-binary",
      "agy-acp",
      "config",
      "guardrails",
      "projects",
      "macos-tcc",
      "cron",
      "env-perms",
      "hooks",
      "memory",
      "skills",
      "curator",
      "telegram",
      "sqlite",
      "systemd",
      "mcp",
      "voice",
      "models",
    ]);
    const check = byId(result, "systemd");
    expect(check.label).toBe("systemd service");
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("running (pid 4321)");
    expect(check.detail).toContain("profile test, unit /home/someone/.config/systemd/user/herald.test.service, enabled at login");
    expect(check.fix).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(seen).toMatchObject({ profile: "test", osHomeDir: home });
    expect(seen!.env.HOME).toBe(home);
    expect(JSON.stringify(result)).not.toContain(DAEMON_TOKEN);
  });

  test("systemd: warn when not installed or stopped; fail when loaded but not running; a systemctl error warns", async () => {
    const notInstalled = await runDoctor(
      baseOptions(makeHome(), {
        platform: "linux",
        readSystemdState: async () => systemdState({ installed: false, loaded: false, running: false, pid: null, state: "not-installed", activeState: "inactive" }),
      }),
    );
    expect(byId(notInstalled, "systemd").status).toBe("warn");
    expect(byId(notInstalled, "systemd").summary).toContain("systemd user unit not installed");
    expect(byId(notInstalled, "systemd").fix).toContain("herald service install");
    expect(notInstalled.ok).toBe(true);

    const stopped = await runDoctor(
      baseOptions(makeHome(), {
        platform: "linux",
        readSystemdState: async () => systemdState({ loaded: false, running: false, pid: null, enabled: false, state: "stopped", activeState: "inactive" }),
      }),
    );
    expect(byId(stopped, "systemd").status).toBe("warn");
    expect(byId(stopped, "systemd").summary).toContain("installed but stopped");
    expect(byId(stopped, "systemd").fix).toContain("herald service start");
    expect(byId(stopped, "systemd").detail).toContain("not enabled");
    expect(stopped.ok).toBe(true);

    const crashed = await runDoctor(
      baseOptions(makeHome(), {
        platform: "linux",
        readSystemdState: async () => systemdState({ running: false, pid: null, state: "loaded-not-running", activeState: "failed" }),
      }),
    );
    expect(byId(crashed, "systemd").status).toBe("fail");
    expect(byId(crashed, "systemd").summary).toBe("loaded but not running (state failed)");
    expect(byId(crashed, "systemd").fix).toContain("journalctl --user -u herald.test.service");
    expect(byId(crashed, "systemd").fix).toContain("herald logs");
    expect(crashed.ok).toBe(false);

    const broken = await runDoctor(
      baseOptions(makeHome(), { platform: "linux", readSystemdState: async () => { throw new Error("systemctl: Command failed"); } }),
    );
    expect(byId(broken, "systemd").status).toBe("warn");
    expect(byId(broken, "systemd").summary).toContain("systemctl query failed");
    expect(broken.ok).toBe(true);
  });

  test("systemd: without systemctl on PATH and no injected reader the check warns instead of running anything", async () => {
    const result = await runDoctor(baseOptions(makeHome(), { platform: "linux", readSystemdState: undefined }));
    expect(byId(result, "systemd").status).toBe("warn");
    expect(byId(result, "systemd").summary).toContain("`systemctl` was not found on PATH");
    expect(byId(result, "systemd").fix).toContain("herald daemon");
    expect(result.ok).toBe(true);
  });

  test("systemd detail carries systemctl stderr but never a secret", async () => {
    const home = makeHome();
    writeFileSync(join(home, "daemon.token"), DAEMON_TOKEN, { mode: 0o600 });
    const result = await runDoctor(
      baseOptions(home, {
        platform: "linux",
        readSystemdState: async () => systemdState({ isActive: { code: 0, stdout: "active\n", stderr: `could not read ${DAEMON_TOKEN}` } }),
      }),
    );
    expect(byId(result, "systemd").detail).toContain("systemctl: could not read [REDACTED]");
    expect(JSON.stringify(result)).not.toContain(DAEMON_TOKEN);
  });

  test("formatDoctorReport shows the systemd row on Linux", async () => {
    const result = await runDoctor(
      baseOptions(makeHome(), {
        platform: "linux",
        readSystemdState: async () => systemdState({ installed: false, loaded: false, running: false, pid: null, state: "not-installed", activeState: "inactive" }),
      }),
    );
    const text = formatDoctorReport(result);
    expect(text).toMatch(/\[WARN\] systemd service: systemd user unit not installed/);
    expect(text).toContain("20 check(s): 16 ok, 2 warning(s), 0 failed, 2 skipped");
    expect(text).not.toContain("launchd service");
  });

  test("on macOS the systemd check never runs and the launchd check is unchanged", async () => {
    let called = false;
    const result = await runDoctor(
      baseOptions(makeHome(), {
        readSystemdState: async () => {
          called = true;
          return systemdState();
        },
      }),
    );
    expect(called).toBe(false);
    expect(result.checks.some((check) => check.id === "systemd")).toBe(false);
    expect(byId(result, "launchd").status).toBe("ok");
  });

});

describe("curator check (Task 17)", () => {
  const DAY = 86_400;
  // A clock anchored at the real time so proposals saved with Date.now() start "fresh".
  const NOW = Math.floor(Date.now() / 1000) + 60;

  test("fresh home -> ok: enabled, never swept, next sweep at the idle window, thresholds in the detail", async () => {
    const home = makeHome();
    const check = byId(await runDoctor(baseOptions(home, { now: () => NOW })), "curator");
    expect(check.label).toBe("skills curator");
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("enabled, last sweep never, next sweep due at the next idle window, 0 run(s)");
    expect(check.detail).toContain("sweep every 24h after 10 idle minute(s); stale after 30d, archive after 90d");
    expect(check.detail).toContain("consolidation on (from 4 agent skills)");
    expect(check.fix).toBeUndefined();
  });

  test("last sweep + interval -> next sweep in Nh; paused -> warn with the resume hint", async () => {
    const home = makeHome();
    writeFileSync(join(home, "skills", ".curator.json"), JSON.stringify({ version: 1, lastSweepAt: NOW - 20 * 3600, runs: 3, paused: false }));
    const running = byId(await runDoctor(baseOptions(home, { now: () => NOW })), "curator");
    expect(running.status).toBe("ok");
    expect(running.summary).toContain("last sweep 20h ago, next sweep in 4h, 3 run(s)");
    // The window is over: due again at the next idle window.
    writeFileSync(join(home, "skills", ".curator.json"), JSON.stringify({ version: 1, lastSweepAt: NOW - 30 * 3600, runs: 4, paused: false }));
    expect(byId(await runDoctor(baseOptions(home, { now: () => NOW })), "curator").summary).toContain("last sweep 1d ago, next sweep due at the next idle window, 4 run(s)");
    writeFileSync(join(home, "skills", ".curator.json"), JSON.stringify({ version: 1, lastSweepAt: NOW - 3600, runs: 5, paused: true }));
    const paused = byId(await runDoctor(baseOptions(home, { now: () => NOW })), "curator");
    expect(paused.status).toBe("warn");
    expect(paused.summary).toContain("paused, last sweep 1h ago, next sweep paused");
    expect(paused.detail).toContain("the curator is paused: no automatic sweep runs");
    expect(paused.fix).toContain("herald curator resume");
  });

  test("a pending proposal older than 7 days -> warn; a fresh one only counted; inverted thresholds -> warn", async () => {
    const home = makeHome();
    saveProposal(home, { lessons: [{ op: "create", name: "fresh-lesson", description: "Use when the fresh lesson applies.", body: "Rule." }] });
    const fresh = byId(await runDoctor(baseOptions(home, { now: () => NOW })), "curator");
    expect(fresh.status).toBe("ok");
    expect(fresh.summary).toContain("1 pending proposal(s)");
    const stale = byId(await runDoctor(baseOptions(home, { now: () => NOW + 8 * DAY })), "curator");
    expect(stale.status).toBe("warn");
    expect(stale.detail).toContain("pending skill proposals older than 7 days: ");
    expect(stale.fix).toContain("herald skill proposals list");

    const inverted = makeHome({ skills: { curator: { staleAfterDays: 90, archiveAfterDays: 90 } } });
    const check = byId(await runDoctor(baseOptions(inverted, { now: () => NOW })), "curator");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("staleAfterDays (90) is not below archiveAfterDays (90)");
    expect(check.fix).toContain("skills.curator.staleAfterDays");
  });

  test("skills or curator disabled -> skip; invalid config -> skip", async () => {
    const skillsOff = byId(await runDoctor(baseOptions(makeHome({ skills: { enabled: false } }))), "curator");
    expect(skillsOff.status).toBe("skip");
    expect(skillsOff.summary).toBe("skipped: skills disabled in config");
    const curatorOff = byId(await runDoctor(baseOptions(makeHome({ skills: { curator: { enabled: false } } }))), "curator");
    expect(curatorOff.status).toBe("skip");
    expect(curatorOff.summary).toBe("skipped: curator disabled in config");
    const broken = mkdtempSync(join(tmpdir(), "herald-doctor-curatorcfg-"));
    tempDirs.push(broken);
    ensureUserDirs(broken);
    writeFileSync(join(broken, "config.json"), "{ not json");
    expect(byId(await runDoctor(baseOptions(broken)), "curator").summary).toBe("skipped: config.json invalid");
  });
});

describe("skills check", () => {
  function writeValidSkill(home: string, name: string): string {
    const dir = join(home, "skills", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use when the ${name} skill applies.\n---\n\nStep one.\n`, { mode: 0o600 });
    return dir;
  }

  test("skills disabled in config -> skip", async () => {
    const home = makeHome({ skills: { enabled: false } });
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("skip");
    expect(check.summary).toContain("skills disabled in config");
  });

  test("config.json invalid -> skip", async () => {
    const home = mkdtempSync(join(tmpdir(), "herald-doctor-skillscfg-"));
    tempDirs.push(home);
    ensureUserDirs(home);
    writeFileSync(join(home, "config.json"), "{ not json");
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("skip");
    expect(check.summary).toContain("config.json invalid");
  });

  test("fresh home -> ok with 0 active and both tier roots in the detail", async () => {
    const home = makeHome();
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("0 active");
    expect(check.summary).toContain("0 problem(s)");
    expect(check.detail).toContain(`profile: ${join(home, "skills")} (mode 0700)`);
    expect(check.detail).toContain(`project demo: ${join(home, "projects", "demo", "skills")} (absent)`);
    expect(check.fix).toBeUndefined();
  });

  test("one valid skill -> ok with 1 active", async () => {
    const home = makeHome();
    writeValidSkill(home, "deploy-checklist");
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("1 active");
    expect(check.fix).toBeUndefined();
  });

  test("a broken skill among valid ones -> warn with the problem line and its fix hint", async () => {
    const home = makeHome();
    writeValidSkill(home, "good");
    const dir = join(home, "skills", "broken");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "SKILL.md"), "no frontmatter here\n", { mode: 0o600 });
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "skills");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain(`missing_frontmatter — ${dir} — start SKILL.md with a --- line`);
    expect(check.fix).toContain("start SKILL.md with a --- line");
    expect(check.summary).toContain("1 problem(s)");
    expect(check.summary).toContain("1 active");
    expect(result.ok).toBe(true); // warnings exit 0
  });

  test("loose permissions on a skill or its SKILL.md -> warn with a chmod hint", async () => {
    const home = makeHome();
    const dir = writeValidSkill(home, "loose");
    chmodSync(dir, 0o755);
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain(`loose permissions: ${dir} mode 0755`);
    expect(check.fix).toContain(`chmod 700 ${dir}`);
  });

  test("profile skills dir chmod 0755 -> fail with the chmod hint", async () => {
    const home = makeHome();
    chmodSync(join(home, "skills"), 0o755);
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "skills");
    expect(check.status).toBe("fail");
    expect(check.fix).toContain(`chmod 700 ${join(home, "skills")}`);
    expect(result.ok).toBe(false);
  });

  test("only broken skills -> fail with `every skill is invalid`", async () => {
    const home = makeHome();
    const dir = join(home, "skills", "broken");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "SKILL.md"), "garbage\n", { mode: 0o600 });
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "skills");
    expect(check.status).toBe("fail");
    expect(check.summary).toBe("every skill is invalid");
    expect(check.fix).toContain("start SKILL.md with a --- line");
    expect(result.ok).toBe(false);
  });

  test("shadowed and disabled skills are counted, valid ones keep the check ok", async () => {
    const home = makeHome({ skills: { disabled: ["beta"] } });
    writeValidSkill(home, "alpha");
    writeValidSkill(home, "beta");
    mkdirSync(join(home, "projects", "demo", "skills", "alpha"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "projects", "demo", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Use when the project alpha skill applies.\n---\n\nStep one.\n",
      { mode: 0o600 },
    );
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("1 active, 1 shadowed, 1 disabled, 0 problem(s)");
  });

  function writeProposal(home: string, id: string, status: string, ts: number): void {
    const dir = join(home, "skills", ".proposals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        ts,
        status,
        actor: "agent",
        lessons: [{ op: "create", name: "learned-rule", description: "Use when the learned rule applies.", body: "Rule." }],
      }),
      { mode: 0o600 },
    );
  }

  test("pending skill proposals -> warn with the count and the proposals hint; applied and dropped ones are not pending", async () => {
    const home = makeHome();
    writeProposal(home, "p_1_aaaaaa", "pending", 1_700_000_001);
    writeProposal(home, "p_2_bbbbbb", "pending", 1_700_000_002);
    writeProposal(home, "p_3_cccccc", "applied", 1_700_000_003);
    writeProposal(home, "p_4_dddddd", "dropped", 1_700_000_004);
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "skills");
    expect(check.status).toBe("warn");
    expect(check.summary).toContain("2 pending proposal(s)");
    expect(check.detail).toContain("pending skill proposals: p_1_aaaaaa, p_2_bbbbbb");
    expect(check.detail).not.toContain("p_3_cccccc");
    expect(check.fix).toContain("herald skill proposals list");
    expect(result.ok).toBe(true); // warnings exit 0
  });

  test("an unreadable proposal file -> warn naming the count", async () => {
    const home = makeHome();
    const dir = join(home, "skills", ".proposals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "garbage.json"), "{ not json", { mode: 0o600 });
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("1 unreadable proposal file(s)");
  });

  test("hub-written skill with extra frontmatter keys or a description not starting with `Use when` -> warn; hand-written ones are not flagged", async () => {
    const home = makeHome();
    // A ledger create entry marks the skill as hub-written (spec §5).
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    appendFileSync(
      join(home, "skills", ".ledger.jsonl"),
      `${JSON.stringify({ id: "l_1_aaaaaa", ts: 1_700_000_000, actor: "agent", action: "create", skillId: "profile/hub-rule", summary: "created profile/hub-rule" })}\n`,
    );
    const dir = join(home, "skills", "hub-rule");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: hub-rule\ndescription: Run this whenever a task fails.\nversion: 2\ntags: [a]\n---\n\nStep one.\n",
      { mode: 0o600 },
    );
    // Same quirks, but no ledger entry: a hand-written skill is not held to the hub contract.
    const hand = join(home, "skills", "hand-rule");
    mkdirSync(hand, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(hand, "SKILL.md"),
      "---\nname: hand-rule\ndescription: Run this by hand when needed.\nversion: 3\n---\n\nStep one.\n",
      { mode: 0o600 },
    );
    const check = byId(await runDoctor(baseOptions(home)), "skills");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("hub-written skill profile/hub-rule: extra frontmatter key(s): version, tags");
    expect(check.detail).toContain('hub-written skill profile/hub-rule: description does not start with "Use when "');
    expect(check.detail).not.toContain("hand-rule");
    expect(check.fix).toContain(`edit ${join(dir, "SKILL.md")}: keep only name and description in the frontmatter`);
    expect(check.fix).toContain(`edit ${join(dir, "SKILL.md")}: start the description with "Use when "`);
    expect(check.summary).toContain("2 active");
  });
});

describe("mcp check (Task 5)", () => {
  function makeExecutable(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), "herald-doctor-mcpbin-"));
    tempDirs.push(dir);
    const binPath = join(dir, name);
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(binPath, 0o755);
    return binPath;
  }

  test("invalid config.json -> skip", async () => {
    const home = makeHome();
    writeFileSync(join(home, "config.json"), "{ not json");
    const check = byId(await runDoctor(baseOptions(home)), "mcp");
    expect(check.id).toBe("mcp");
    expect(check.status).toBe("skip");
    expect(check.summary).toBe("skipped: config.json invalid");
  });

  test("no MCP servers configured -> ok", async () => {
    const home = makeHome();
    const check = byId(await runDoctor(baseOptions(home)), "mcp");
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("no MCP servers configured");
    expect(check.fix).toBeUndefined();
  });

  test("disabled servers only -> ok without validating missing binary or vars", async () => {
    const home = makeHome({
      mcpServers: [
        {
          name: "off-server",
          type: "stdio",
          command: "/does/not/exist/mcp",
          env: { API_KEY: "${MISSING_OFF_KEY}" },
          enabled: false,
        },
      ],
    });
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "mcp");
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("1 MCP server(s) configured, all disabled");
    expect(check.fix).toBeUndefined();
  });

  test("valid stdio (absolute executable) and http (when capability advertised) -> ok, zero secret values leaked", async () => {
    const bin = makeExecutable("mcp-server");
    const apiSecret = "super_secret_mcp_value_xyz_987";
    const home = makeHome(
      {
        mcpServers: [
          {
            name: "fs",
            type: "stdio",
            command: bin,
            args: ["--root", tmpdir()],
            env: { MCP_API_KEY: "${MCP_API_KEY}" },
          },
          {
            name: "remote",
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${MCP_API_KEY}" },
          },
        ],
      },
      `MCP_API_KEY=${apiSecret}\n`,
    );
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          loadSession: true,
          systemPromptAppend: true,
          mcpCapabilities: { http: true },
        }),
      }),
    );
    const check = byId(result, "mcp");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("2 enabled");
    expect(check.detail).toContain("MCP_API_KEY=set");
    expect(check.fix).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(apiSecret);
  });

  test("missing or non-executable absolute stdio binary -> warn with actionable fix", async () => {
    const missingBin = join(tmpdir(), "herald-doctor-missing-mcp-bin");
    const nonExecDir = mkdtempSync(join(tmpdir(), "herald-doctor-noexec-"));
    tempDirs.push(nonExecDir);
    const nonExecBin = join(nonExecDir, "mcp-noexec");
    writeFileSync(nonExecBin, "#!/bin/sh\n", { mode: 0o644 });
    chmodSync(nonExecBin, 0o644);

    const home = makeHome({
      mcpServers: [
        { name: "gone", type: "stdio", command: missingBin },
        { name: "noexec", type: "stdio", command: nonExecBin },
      ],
    });
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "mcp");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain(missingBin);
    expect(check.detail).toContain("not found");
    expect(check.detail).toContain(nonExecBin);
    expect(check.detail).toContain("not executable");
    expect(check.fix).toContain(`chmod +x ${nonExecBin}`);
    expect(result.ok).toBe(true);
  });

  test("bare stdio command warns that ACP prefers absolute paths (both found on PATH and missing)", async () => {
    const bin = makeExecutable("bare-mcp");
    const binDir = join(bin, "..");
    const home = makeHome({
      mcpServers: [
        { name: "found-bare", type: "stdio", command: "bare-mcp" },
        { name: "missing-bare", type: "stdio", command: "no-such-mcp-binary" },
      ],
    });
    const result = await runDoctor(baseOptions(home, { env: { HOME: home, PATH: binDir } }));
    const check = byId(result, "mcp");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("found-bare");
    expect(check.detail).toContain("absolute path");
    expect(check.detail).toContain(bin);
    expect(check.detail).toContain("missing-bare");
    expect(check.detail).toContain("not found on PATH");
    expect(check.fix).toContain(bin);
    expect(result.ok).toBe(true);
  });

  test("missing ${VAR} and blocked hub secret placeholders -> warn without leaking any secret value", async () => {
    const bin = makeExecutable("mcp-vars");
    const home = makeHome(
      {
        mcpServers: [
          {
            name: "missing-var",
            type: "stdio",
            command: bin,
            env: { TOKEN: "${MISSING_MCP_TOKEN}" },
          },
          {
            name: "blocked-var",
            type: "http",
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer ${TELEGRAM_BOT_TOKEN}",
              "X-Daemon": "${DAEMON_TOKEN}",
            },
          },
        ],
      },
      `TELEGRAM_BOT_TOKEN=${TOKEN}\n`,
    );
    writeFileSync(join(home, "daemon.token"), DAEMON_TOKEN, { mode: 0o600 });
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          mcpCapabilities: { http: true },
        }),
      }),
    );
    const check = byId(result, "mcp");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("MISSING_MCP_TOKEN");
    expect(check.detail).toContain("missing");
    expect(check.detail).toContain("TELEGRAM_BOT_TOKEN");
    expect(check.detail).toContain("DAEMON_TOKEN");
    expect(check.detail).toContain("blocked");
    expect(check.fix).toContain("MISSING_MCP_TOKEN");
    expect(check.fix).toContain(".env");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(DAEMON_TOKEN);
    expect(result.ok).toBe(true);
  });

  test("http capability mismatch warns when handshake defines mcpCapabilities without http: true, skips warning when undefined", async () => {
    const home = makeHome({
      mcpServers: [{ name: "web", type: "http", url: "https://example.com/mcp" }],
    });
    const unsupported = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          mcpCapabilities: { http: false },
        }),
      }),
    );
    expect(byId(unsupported, "mcp").status).toBe("warn");
    expect(byId(unsupported, "mcp").detail).toContain("http");

    const emptyCaps = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          mcpCapabilities: {},
        }),
      }),
    );
    expect(byId(emptyCaps, "mcp").status).toBe("warn");
    expect(byId(emptyCaps, "mcp").detail).toContain("http");

    const omitted = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({ ok: true }),
      }),
    );
    expect(byId(omitted, "mcp").status).toBe("ok");
  });

  test("sse warns unless handshake advertises mcpCapabilities.sse === true", async () => {
    const home = makeHome({
      mcpServers: [{ name: "stream", type: "sse", url: "https://example.com/sse" }],
    });
    const httpOnly = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          mcpCapabilities: { http: true },
        }),
      }),
    );
    expect(byId(httpOnly, "mcp").status).toBe("warn");
    expect(byId(httpOnly, "mcp").detail).toContain("sse");
    expect(byId(httpOnly, "mcp").detail).toContain("not advertised by the ACP agent");

    const noCaps = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({ ok: true }),
      }),
    );
    expect(byId(noCaps, "mcp").status).toBe("warn");
    expect(byId(noCaps, "mcp").detail).toContain("sse");
    expect(byId(noCaps, "mcp").detail).toContain("handshake capabilities unavailable");

    const advertised = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({
          ok: true,
          mcpCapabilities: { http: true, sse: true },
        }),
      }),
    );
    expect(byId(advertised, "mcp").status).toBe("ok");
  });

  test("project overrides: project-only servers validated, disabled profile + enabled project validated, identical clone not double-reported", async () => {
    const missingProfileBin = join(tmpdir(), "herald-doctor-mcp-shared-missing");
    const missingProjectBin = join(tmpdir(), "herald-doctor-mcp-proj-missing");
    const home = makeHome({
      mcpServers: [
        { name: "shared", type: "stdio", command: missingProfileBin },
        { name: "revived", type: "stdio", command: missingProjectBin, enabled: false },
      ],
      projects: [
        {
          slug: "demo",
          paths: [tmpdir()],
          mcpServers: [
            // Exact clone of profile "shared" (e.g. from enable override) — must not double-report.
            { name: "shared", type: "stdio", command: missingProfileBin },
            // Enables profile-disabled "revived" — must be checked.
            { name: "revived", type: "stdio", command: missingProjectBin, enabled: true },
            // Project-only server — must be checked.
            { name: "proj-only", type: "sse", url: "https://example.com/sse" },
          ],
        },
      ],
    });
    const result = await runDoctor(
      baseOptions(home, {
        runAcpHandshake: async () => ({ ok: true, mcpCapabilities: { http: true } }),
      }),
    );
    const check = byId(result, "mcp");
    expect(check.status).toBe("warn");
    const sharedHits = (check.detail ?? "").split("\n").filter((line) => line.includes(missingProfileBin));
    expect(sharedHits).toHaveLength(1);
    expect(check.detail).toContain("revived (project demo)");
    expect(check.detail).toContain("proj-only (project demo)");
  });

  test("non-identical override sharing an issue with profile never prints a false `: ok` line", async () => {
    const bin = makeExecutable("mcp-dedupe");
    const home = makeHome({
      mcpServers: [
        {
          name: "shared",
          type: "stdio",
          command: bin,
          args: ["--profile"],
          env: { API_KEY: "${MISSING_SHARED_KEY}" },
        },
      ],
      projects: [
        {
          slug: "demo",
          paths: [tmpdir()],
          mcpServers: [
            {
              name: "shared",
              type: "stdio",
              command: bin,
              args: ["--project"],
              env: { API_KEY: "${MISSING_SHARED_KEY}" },
            },
          ],
        },
      ],
    });
    const check = byId(await runDoctor(baseOptions(home)), "mcp");
    expect(check.status).toBe("warn");
    expect(check.detail).not.toContain("shared (project demo) (stdio): ok");
    expect(check.detail).toContain("shared (project demo) (stdio): same issue(s) reported above");
    const missingHits = (check.detail ?? "")
      .split("\n")
      .filter((line) => line.includes("missing env var MISSING_SHARED_KEY"));
    expect(missingHits).toHaveLength(1);
    expect(check.summary).toContain("1 issue(s)");
  });

  test("defaultAcpHandshake returns mcpCapabilities: {} when agentCapabilities omits mcpCapabilities", async () => {
    const fakeRunner = {
      startSession: async () => ({
        sessionId: "s_1",
        agentCapabilities: {},
        loadSessionSupported: true,
        systemPromptAppendSupported: false,
        models: undefined,
      }),
      closeSession: async () => {},
      close: async () => {},
      stderrTail: "",
    };
    const result = await defaultAcpHandshake(
      { cwd: tmpdir(), secretValues: [] },
      () => fakeRunner as unknown as import("../src/acp/runner").AgyAcpRunner,
    );
    expect(result.ok).toBe(true);
    expect(result.mcpCapabilities).toEqual({});

    // Verify checkMcp flags http mismatch when handshake reports empty mcpCapabilities.
    const home = makeHome({
      mcpServers: [{ name: "web", type: "http", url: "https://example.com/mcp" }],
    });
    const doctorResult = await runDoctor(
      baseOptions(home, { runAcpHandshake: async () => result }),
    );
    expect(byId(doctorResult, "mcp").status).toBe("warn");
    expect(byId(doctorResult, "mcp").detail).toContain("agent did not advertise http MCP capability");
  });
});

describe("models check", () => {
  test("extractAvailableModelIds supports availableModels objects and string arrays with trimming/dedupe", () => {
    expect(
      extractAvailableModelIds({
        availableModels: [
          { modelId: " gemini-4-hydrogen-low " },
          { modelId: "gemini-4-hydrogen-low" },
          { modelId: "" },
          { modelId: "   " },
          { modelId: "gemini-4-hydrogen-high" },
          { name: "no-id" },
        ],
      }),
    ).toEqual(["gemini-4-hydrogen-low", "gemini-4-hydrogen-high"]);

    expect(extractAvailableModelIds([" alpha ", "alpha", "beta", "", 42])).toEqual(["alpha", "beta"]);
    expect(extractAvailableModelIds(undefined)).toEqual([]);
    expect(extractAvailableModelIds(null)).toEqual([]);
    expect(extractAvailableModelIds({})).toEqual([]);
  });

  test("checkModels skips when config is null or handshake omitted models", () => {
    const cfg = appConfigSchema.parse({});
    expect(checkModels(null, { availableModels: [{ modelId: "gemini-4-hydrogen-low" }] }).status).toBe("skip");
    expect(checkModels(cfg, undefined).status).toBe("skip");
    expect(checkModels(cfg, { availableModels: [] }).status).toBe("skip");
  });

  test("checkModels reports agent defaults when all roles are empty", () => {
    const cfg = appConfigSchema.parse({});
    const check = checkModels(cfg, {
      availableModels: [
        { modelId: "gemini-4-hydrogen-low" },
        { modelId: "gemini-4-hydrogen-medium" },
      ],
    });
    expect(check.id).toBe("models");
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("using ACP agent defaults (2 available)");
    expect(check.fix).toBeUndefined();
  });

  test("checkModels returns ok when all 6 roles are valid", () => {
    const cfg = appConfigSchema.parse({
      models: {
        hub: "gemini-4-hydrogen-low",
        worker: "gemini-4-hydrogen-medium",
        complexWorker: "gemini-4-hydrogen-high",
        judge: "gemini-4-hydrogen-medium",
        reflector: "gemini-4-hydrogen-low",
        curator: "gemini-4-hydrogen-low",
      },
    });
    const check = checkModels(cfg, {
      availableModels: [
        { modelId: "gemini-4-hydrogen-low" },
        { modelId: "gemini-4-hydrogen-medium" },
        { modelId: "gemini-4-hydrogen-high" },
      ],
    });
    expect(check.id).toBe("models");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("6 model roles valid");
    expect(check.fix).toBeUndefined();
  });

  test("checkModels reports mixed configured + agent default roles", () => {
    const cfg = appConfigSchema.parse({
      models: {
        hub: "gemini-4-hydrogen-low",
        worker: "gemini-4-hydrogen-medium",
      },
    });
    const check = checkModels(cfg, {
      availableModels: [
        { modelId: "gemini-4-hydrogen-low" },
        { modelId: "gemini-4-hydrogen-medium" },
      ],
    });
    expect(check.status).toBe("ok");
    expect(check.summary).toBe("2 configured model role(s) valid, 4 using agent default (2 available)");
  });

  test("checkModels warns with prefix/family suggestion for unknown models (e.g. gemini-4-hydrogen -> -low)", () => {
    const cfg = appConfigSchema.parse({
      models: {
        hub: "gemini-4-hydrogen",
        worker: "gemini-4-hydrogen-medium",
        complexWorker: "gemini-4-hydrogen-high",
        judge: "gemini-4-hydrogen-medium",
        reflector: "gemini-4-hydrogen-low",
        curator: "claude-opus-typo",
      },
    });
    const check = checkModels(cfg, {
      availableModels: [
        { modelId: "gemini-4-hydrogen-low" },
        { modelId: "gemini-4-hydrogen-medium" },
        { modelId: "gemini-4-hydrogen-high" },
        { modelId: "claude-opus-5-5" },
      ],
    });
    expect(check.status).toBe("warn");
    expect(check.detail).toContain('models.hub: "gemini-4-hydrogen" is not available (did you mean "gemini-4-hydrogen-low"?)');
    expect(check.detail).toContain('models.curator: "claude-opus-typo" is not available (did you mean "claude-opus-5-5"?)');
    expect(check.fix).toContain('set models.hub to "gemini-4-hydrogen-low"');
  });

  test("checkModels matches shared hyphen tokens across extra version segments (gemini-4-helium-medium -> gemini-helium-medium)", () => {
    const cfg = appConfigSchema.parse({
      models: {
        hub: "gemini-4-helium-medium",
        worker: "gemini-4-helium-high",
      },
    });
    const check = checkModels(cfg, {
      availableModels: [
        { modelId: "gemini-4-neon-high" },
        { modelId: "gemini-4-neon-medium" },
        { modelId: "gemini-helium-high" },
        { modelId: "gemini-helium-medium" },
        { modelId: "gemini-helium-low" },
      ],
    });
    expect(check.status).toBe("warn");
    expect(check.detail).toContain('models.hub: "gemini-4-helium-medium" is not available (did you mean "gemini-helium-medium"?)');
    expect(check.detail).toContain('models.worker: "gemini-4-helium-high" is not available (did you mean "gemini-helium-high"?)');
  });

  test("runDoctor wires ACP models into the models check", async () => {
    const home = makeHome({ models: { hub: "gemini-4-hydrogen" } });
    const result = await runDoctor(baseOptions(home));
    const check = byId(result, "models");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("gemini-4-hydrogen-low");
    expect(result.ok).toBe(true);
  });
});

describe("defaultQuickCheck", () => {
  test("reports a non-ok verdict for garbage and never creates a missing database", () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-doctor-qc-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "garbage.db"), "\0\0\0not sqlite");
    const verdict = defaultQuickCheck(join(dir, "garbage.db"));
    expect(verdict.ok).toBe(false);
    expect(verdict.detail.length).toBeGreaterThan(0);
    mkdirSync(join(dir, "sub"), { recursive: true });
    expect(defaultQuickCheck(join(dir, "does-not-exist.db")).ok).toBe(false);
    expect(() => readFileSync(join(dir, "does-not-exist.db"))).toThrow();
  });
});

describe("guardrails OS sandbox check (v0.13.0)", () => {
  const mockSystemdRunning: SystemdServiceState = {
    state: "running",
    installed: true,
    loaded: true,
    running: true,
    pid: 4321,
    enabled: true,
    activeState: "active",
    unit: "herald.test.service",
    unitPath: "/home/someone/.config/systemd/user/herald.test.service",
    isEnabled: { code: 0, stdout: "enabled\n", stderr: "" },
    isActive: { code: 0, stdout: "active\n", stderr: "" },
  };

  test.skipIf(process.platform !== "darwin")(
    "reports sandbox os (sandbox-exec) when enabled on macOS and keeps total check count at 20",
    async () => {
      const home = makeHome({ guardrails: { mode: "workspace", sandbox: "os" } });
      const result = await runDoctor(baseOptions(home, { platform: "darwin" }));
      expect(result.checks.length).toBe(20);
      const check = byId(result, "guardrails");
      expect(check.status).toBe("ok");
      expect(check.summary).toContain("sandbox os (sandbox-exec)");
    },
  );

  test("warns with fix hint on Linux when sandbox is os and bwrap is missing", async () => {
    const home = makeHome({ guardrails: { mode: "workspace", sandbox: "os" } });
    const result = await runDoctor(
      baseOptions(home, {
        platform: "linux",
        env: { PATH: "/nonexistent-bin-dir" },
        readSystemdState: async () => mockSystemdRunning,
      }),
    );
    expect(result.checks.length).toBe(20);
    const check = byId(result, "guardrails");
    expect(check.status).toBe("warn");
    expect(check.summary).toContain("OS sandbox enabled but unavailable");
    expect(check.fix).toContain("bwrap");
  });

  test("reports sandbox os (bwrap) on Linux when bwrap exists on PATH", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "herald-bwrap-bin-"));
    tempDirs.push(binDir);
    writeFileSync(join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const home = makeHome({ guardrails: { mode: "workspace", sandbox: "os" } });
    const result = await runDoctor(
      baseOptions(home, {
        platform: "linux",
        env: { PATH: binDir },
        readSystemdState: async () => mockSystemdRunning,
      }),
    );
    expect(result.checks.length).toBe(20);
    const check = byId(result, "guardrails");
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("sandbox os (bwrap)");
  });
});

describe("doctor --network and proxy/geo-block/TCC hints", () => {
  const closedPorts = async (targets: Array<{ host: string; port: number; label: string }>): Promise<LocalProxyListener[]> =>
    targets.map((t) => ({ ...t, open: false }));

  const healthyGitHub = async (): Promise<GitHubProbeResult> => ({
    ssh: { ok: true, available: true, detail: "Hi octocat! You've successfully authenticated" },
    gh: { ok: true, available: true, detail: "Logged in to github.com account octocat" },
  });

  test("pure helpers: sanitizeProxyUrl, inspectProxyEnv, isGeoBlockErrorText, isMacosTccErrorText", () => {
    expect(sanitizeProxyUrl("http://alice:supersecret@127.0.0.1:7890")).toBe("http://[REDACTED]@127.0.0.1:7890");
    expect(sanitizeProxyUrl("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");

    const inspected = inspectProxyEnv({
      HTTP_PROXY: "http://alice:pass123@127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:8080",
      HTTPS_PROXY: "ftp://bad.example:21",
      NO_PROXY: "example.com",
    });
    expect(inspected.hasActiveProxy).toBe(true);
    expect(inspected.caseMismatches).toEqual(["HTTP_PROXY != http_proxy"]);
    expect(inspected.invalidUrls).toEqual([{ key: "HTTPS_PROXY", value: "ftp://bad.example:21" }]);
    expect(inspected.configuredLoopbackPorts.map((p) => p.port)).toEqual([7890, 8080]);
    expect(inspected.missingLoopbackNoProxy).toBe(true);
    expect(JSON.stringify(inspected)).not.toContain("pass123");

    expect(isGeoBlockErrorText("FAILED_PRECONDITION: User location is not supported for the API use")).toBe(true);
    expect(isGeoBlockErrorText("This feature is not available in your region")).toBe(true);
    expect(isGeoBlockErrorText("connection refused")).toBe(false);

    expect(isMacosTccErrorText("EPERM: operation not permitted, scandir")).toBe(true);
    expect(isMacosTccErrorText("ENOENT: no such file")).toBe(false);
  });

  test("normal doctor (without --network) surfaces lightweight proxy, geo-block, and macOS TCC hints while keeping 20 checks", async () => {
    // Active proxy hint in normal output (credentials redacted)
    const proxyHome = makeHome();
    const proxyRes = await runDoctor(
      baseOptions(proxyHome, {
        env: {
          HOME: proxyHome,
          PATH: "/fake/bin",
          HTTPS_PROXY: "http://user:proxy_secret_pw@127.0.0.1:7890",
        },
      }),
    );
    expect(proxyRes.checks).toHaveLength(20);
    expect(byId(proxyRes, "agy-acp").detail).toContain("proxy env active: HTTPS_PROXY=http://[REDACTED]@127.0.0.1:7890");
    expect(byId(proxyRes, "agy-acp").detail).toContain("herald doctor --network");
    expect(JSON.stringify(proxyRes)).not.toContain("proxy_secret_pw");

    // Geo-block failure on agy-acp produces actionable region/proxy fix
    const geoHome = makeHome();
    const geoRes = await runDoctor(
      baseOptions(geoHome, {
        runAcpHandshake: async () => ({
          ok: false,
          error: "FAILED_PRECONDITION (code 400): User location is not supported for the API use",
        }),
      }),
    );
    expect(geoRes.checks).toHaveLength(20);
    expect(byId(geoRes, "agy-acp").status).toBe("fail");
    expect(byId(geoRes, "agy-acp").summary).toContain("region/geo-block");
    expect(byId(geoRes, "agy-acp").fix).toContain("herald doctor --network");
    expect(byId(geoRes, "agy-acp").fix).toContain("HTTP_PROXY");

    // macOS TCC EPERM failure on agy-acp produces actionable TCC fix
    const tccHome = makeHome();
    const tccRes = await runDoctor(
      baseOptions(tccHome, {
        platform: "darwin",
        runAcpHandshake: async () => ({
          ok: false,
          error: "EPERM: operation not permitted",
        }),
      }),
    );
    expect(tccRes.checks).toHaveLength(20);
    expect(byId(tccRes, "agy-acp").status).toBe("fail");
    expect(byId(tccRes, "agy-acp").summary).toContain("macOS TCC");
    expect(byId(tccRes, "agy-acp").fix).toContain("Privacy & Security");
    expect(byId(tccRes, "agy-acp").fix).toContain("herald doctor --fix");
  });

  test("runDoctor with network: true appends network-proxy and network-github (22 checks, offline mocked)", async () => {
    const home = makeHome();
    const result = await runDoctor(
      baseOptions(home, {
        network: true,
        probeLocalProxyPorts: closedPorts,
        probeGitHub: healthyGitHub,
      }),
    );
    expect(result.checks).toHaveLength(22);
    expect(result.checks.slice(-2).map((c) => c.id)).toEqual(["network-proxy", "network-github"]);
    expect(byId(result, "network-proxy").status).toBe("ok");
    expect(byId(result, "network-proxy").summary).toContain("direct connection");
    expect(byId(result, "network-github").status).toBe("ok");
    expect(byId(result, "network-github").summary).toBe("GitHub SSH and gh CLI authenticated");
    expect(result.ok).toBe(true);
  });

  test("checkNetworkProxy detects dead proxy, missing NO_PROXY, case mismatch, and multiple local proxy conflicts", async () => {
    const home = makeHome();

    // Healthy configured proxy + NO_PROXY loopback bypass + open port
    const okCheck = await checkNetworkProxy(
      baseOptions(home, {
        env: {
          HOME: home,
          HTTPS_PROXY: "http://127.0.0.1:7890",
          NO_PROXY: "localhost,127.0.0.1",
        },
        probeLocalProxyPorts: async (targets) =>
          targets.map((t) => ({ ...t, open: t.port === 7890 })),
      }),
    );
    expect(okCheck.status).toBe("ok");
    expect(okCheck.summary).toContain("proxy configured");
    expect(okCheck.fix).toBeUndefined();

    // Dead configured port + missing NO_PROXY + case mismatch + 2 conflicting listeners
    const warnCheck = await checkNetworkProxy(
      baseOptions(home, {
        env: {
          HOME: home,
          HTTP_PROXY: "http://127.0.0.1:9999",
          http_proxy: "http://127.0.0.1:8888",
        },
        probeLocalProxyPorts: async (targets) =>
          targets.map((t) => ({ ...t, open: t.port === 7890 || t.port === 10808 })),
      }),
    );
    expect(warnCheck.status).toBe("warn");
    expect(warnCheck.summary).toContain("case mismatch");
    expect(warnCheck.summary).toContain("configured local proxy not listening");
    expect(warnCheck.summary).toContain("NO_PROXY does not bypass localhost/127.0.0.1");
    expect(warnCheck.summary).toContain("2 local proxy listeners active");
    expect(warnCheck.fix).toContain('NO_PROXY="localhost,127.0.0.1"');

    // Geo-block with no proxy env vars but an active local listener gives concrete export hint
    const geoHintCheck = await checkNetworkProxy(
      baseOptions(home, {
        env: { HOME: home },
        probeLocalProxyPorts: async (targets) =>
          targets.map((t) => ({ ...t, open: t.port === 7890 })),
      }),
      { geoBlocked: true },
    );
    expect(geoHintCheck.status).toBe("warn");
    expect(geoHintCheck.summary).toContain("geo-block");
    expect(geoHintCheck.fix).toContain("export HTTPS_PROXY=http://127.0.0.1:7890");
  });

  test("checkNetworkGitHub handles SSH/gh combinations without leaking secrets", async () => {
    const home = makeHome();

    const sshOnly = await checkNetworkGitHub(
      baseOptions(home, {
        probeGitHub: async () => ({
          ssh: { ok: true, available: true, detail: "Hi dev! You've successfully authenticated" },
          gh: { ok: false, available: false, detail: "gh CLI not installed" },
        }),
      }),
      [],
    );
    expect(sshOnly.status).toBe("ok");
    expect(sshOnly.summary).toContain("gh CLI not installed");

    const ghNotLogged = await checkNetworkGitHub(
      baseOptions(home, {
        probeGitHub: async () => ({
          ssh: { ok: true, available: true, detail: "Hi dev! You've successfully authenticated" },
          gh: { ok: false, available: true, detail: "You are not logged into any GitHub hosts." },
        }),
      }),
      [],
    );
    expect(ghNotLogged.status).toBe("warn");
    expect(ghNotLogged.fix).toContain("gh auth login");

    const sshFailed = await checkNetworkGitHub(
      baseOptions(home, {
        probeGitHub: async () => ({
          ssh: { ok: false, available: true, detail: "Permission denied (publickey)." },
          gh: { ok: true, available: true, detail: "Logged in to github.com" },
        }),
      }),
      [],
    );
    expect(sshFailed.status).toBe("warn");
    expect(sshFailed.fix).toContain("ssh-add -l");

    const bothFailed = await checkNetworkGitHub(
      baseOptions(home, {
        probeGitHub: async () => ({
          ssh: { ok: false, available: true, detail: "timed out connecting to github.com:22" },
          gh: { ok: false, available: true, detail: "not logged in" },
        }),
      }),
      [],
    );
    expect(bothFailed.status).toBe("warn");
    expect(bothFailed.fix).toContain("gh auth login");
  });

  test("defaultProbeLocalProxyPorts detects an ephemeral loopback listener and reports closed port as false", async () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {},
      },
    });
    const openPort = server.port;
    // Find a closed port by opening and immediately stopping a second listener
    const temp = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {},
      },
    });
    const closedPort = temp.port;
    temp.stop(true);

    try {
      const results = await defaultProbeLocalProxyPorts(
        [
          { host: "127.0.0.1", port: openPort, label: "test-open" },
          { host: "127.0.0.1", port: closedPort, label: "test-closed" },
        ],
        500,
      );
      expect(results).toEqual([
        { host: "127.0.0.1", port: openPort, label: "test-open", open: true },
        { host: "127.0.0.1", port: closedPort, label: "test-closed", open: false },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("lightweight chat /doctor mode & formatDoctorChatSummary", () => {
  test("lightweight mode skips live ACP handshake and Telegram HTTP getMe while validating local state and cached models", async () => {
    const home = makeHome(
      { models: { hub: "gemini-4-hydrogen-low" } },
      `TELEGRAM_BOT_TOKEN=${TOKEN}\n`,
    );
    const db = openDatabase(join(home, "hub.db"));
    db.run("INSERT OR REPLACE INTO hub_state(key, value) VALUES('telegram_chat_id', '12345')");
    db.close();

    const opts = baseOptions(home, {
      lightweight: true,
      cachedAvailableModels: ["gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"],
    });
    // Explicitly omit runAcpHandshake and telegramGetMe so any live spawn/fetch would fail or hang.
    delete opts.runAcpHandshake;
    delete opts.telegramGetMe;

    const result = await runDoctor(opts);
    expect(result.ok).toBe(true);
    const acpCheck = byId(result, "agy-acp");
    expect(acpCheck.status).toBe("skip");
    expect(acpCheck.summary).toContain("lightweight");

    const tgCheck = byId(result, "telegram");
    expect(tgCheck.status).toBe("ok");
    expect(tgCheck.summary).toContain("chat bound");
    expect(tgCheck.summary).toContain("lightweight");

    const modelsCheck = byId(result, "models");
    expect(modelsCheck.status).toBe("ok");

    const summary = formatDoctorChatSummary(result);
    expect(summary).toContain("Herald doctor");
    expect(summary).toContain("Tip: run `herald doctor` in a terminal");
    expect(summary).not.toContain(TOKEN);
    expect(summary).not.toContain(DAEMON_TOKEN);
  });

  test("formatDoctorChatSummary surfaces failures and warnings with fix hints concisely", () => {
    const summary = formatDoctorChatSummary({
      ok: false,
      checks: [
        { id: "bun", label: "Bun runtime", status: "ok", summary: "Bun 1.4.0" },
        {
          id: "projects",
          label: "projects",
          status: "warn",
          summary: "1 path missing",
          fix: "Fix paths in config.json",
        },
        {
          id: "env-perms",
          label: "private files",
          status: "fail",
          summary: "secrets are readable by other users",
          fix: "chmod 600 ~/.herald/.env",
        },
        { id: "agy-acp", label: "agy acp handshake", status: "skip", summary: "skipped in lightweight chat check" },
      ],
    });
    expect(summary).toContain("❌ Herald doctor — 1 failed, 1 warning(s) (1 ok, 1 skipped)");
    expect(summary).toContain("❌ private files: secrets are readable by other users");
    expect(summary).toContain("fix: chmod 600 ~/.herald/.env");
    expect(summary).toContain("⚠️ projects: 1 path missing");
    expect(summary).toContain("✓ OK (1): bun");
    expect(summary).toContain("· Skipped (1): agy-acp");
  });
});

describe("doctor --fix: legacy rm -rf / migration & skills/ permissions", () => {
  test("migrateLegacyBroadRmRfGuardrails replaces rm\\s+-rf\\s+/ at profile and project levels, deduplicates, and is idempotent", () => {
    const home = makeHome({
      guardrails: {
        mode: "auto",
        requireApprovalPatterns: [
          "git\\s+push.*\\b(main|master)\\b",
          LEGACY_BROAD_RM_RF_PATTERN,
          "custom\\s+rule",
        ],
      },
      projects: [
        {
          slug: "demo",
          paths: [tmpdir()],
          guardrails: {
            requireApprovalPatterns: [LEGACY_BROAD_RM_RF_PATTERN, DESTRUCTIVE_RM_RF_PATTERN],
          },
        },
      ],
    });
    const cfgPath = join(home, "config.json");

    expect(migrateLegacyBroadRmRfGuardrails(cfgPath)).toBe(true);
    const updated = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      guardrails: { requireApprovalPatterns: string[] };
      projects: Array<{ guardrails: { requireApprovalPatterns: string[] } }>;
    };
    expect(updated.guardrails.requireApprovalPatterns).toEqual([
      "git\\s+push.*\\b(main|master)\\b",
      DESTRUCTIVE_RM_RF_PATTERN,
      "custom\\s+rule",
    ]);
    expect(updated.projects[0]?.guardrails.requireApprovalPatterns).toEqual([DESTRUCTIVE_RM_RF_PATTERN]);

    // Idempotent on second call.
    expect(migrateLegacyBroadRmRfGuardrails(cfgPath)).toBe(false);
  });

  test("runDoctor warns on legacy broad rm -rf / pattern (alone and combined with legacy force-push)", async () => {
    const rmOnlyHome = makeHome({
      guardrails: {
        mode: "auto",
        requireApprovalPatterns: ["git\\s+push.*\\b(main|master)\\b", LEGACY_BROAD_RM_RF_PATTERN],
      },
    });
    const rmCheck = byId(await runDoctor(baseOptions(rmOnlyHome)), "guardrails");
    expect(rmCheck.status).toBe("warn");
    expect(rmCheck.summary).toContain("rm\\s+-rf\\s+/");
    expect(rmCheck.fix).toContain("herald doctor --fix");

    const bothHome = makeHome({
      guardrails: {
        mode: "auto",
        denyPatterns: ["--no-verify", LEGACY_FORCE_PUSH_DENY_PATTERN],
        requireApprovalPatterns: ["git\\s+push.*\\b(main|master)\\b", LEGACY_BROAD_RM_RF_PATTERN],
      },
    });
    const bothCheck = byId(await runDoctor(baseOptions(bothHome)), "guardrails");
    expect(bothCheck.status).toBe("warn");
    expect(bothCheck.summary).toContain("force-push");
    expect(bothCheck.summary).toContain("rm\\s+-rf\\s+/");
    expect(bothCheck.fix).toContain("herald doctor --fix");
  });

  test("fixSkillsPermissions tightens profile and project skills trees to 0700/0600 and skips symlinks", () => {
    const home = makeHome();
    const skillDir = join(home, "skills", "my-skill");
    const refsDir = join(skillDir, "references");
    mkdirSync(refsDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: my-skill\ndescription: Use when testing permissions.\n---\n\nBody.\n",
    );
    writeFileSync(join(refsDir, "guide.md"), "# Guide\n");

    const projSkillDir = join(home, "projects", "demo", "skills", "proj-skill");
    mkdirSync(projSkillDir, { recursive: true });
    writeFileSync(
      join(projSkillDir, "SKILL.md"),
      "---\nname: proj-skill\ndescription: Use when testing project skill permissions.\n---\n\nBody.\n",
    );

    // External target pointed to by a symlink must NOT be chmodded.
    const outsideDir = mkdtempSync(join(tmpdir(), "herald-outside-sym-"));
    tempDirs.push(outsideDir);
    const outsideFile = join(outsideDir, "keep-mode.txt");
    writeFileSync(outsideFile, "untouched");
    chmodSync(outsideFile, 0o644);
    symlinkSync(outsideFile, join(skillDir, "ext-link.txt"));

    chmodSync(join(home, "skills"), 0o755);
    chmodSync(skillDir, 0o755);
    chmodSync(refsDir, 0o755);
    chmodSync(join(skillDir, "SKILL.md"), 0o644);
    chmodSync(join(refsDir, "guide.md"), 0o644);
    chmodSync(join(home, "projects", "demo", "skills"), 0o755);
    chmodSync(projSkillDir, 0o755);
    chmodSync(join(projSkillDir, "SKILL.md"), 0o644);

    const fixedCount = fixSkillsPermissions(home);
    expect(fixedCount).toBe(8);
    expect(statSync(join(home, "skills")).mode & 0o777).toBe(0o700);
    expect(statSync(skillDir).mode & 0o777).toBe(0o700);
    expect(statSync(refsDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(skillDir, "SKILL.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(refsDir, "guide.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "projects", "demo", "skills")).mode & 0o777).toBe(0o700);
    expect(statSync(projSkillDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(projSkillDir, "SKILL.md")).mode & 0o777).toBe(0o600);
    // External symlink target was never touched.
    expect(statSync(outsideFile).mode & 0o777).toBe(0o644);

    // Second pass is a no-op.
    expect(fixSkillsPermissions(home)).toBe(0);
  });

  test("herald doctor --fix clears both legacy rm -rf / and skills/ permission warnings end-to-end", async () => {
    const home = makeHome({
      guardrails: {
        mode: "auto",
        requireApprovalPatterns: [
          "git\\s+push.*\\b(main|master)\\b",
          LEGACY_BROAD_RM_RF_PATTERN,
        ],
      },
    });
    const skillDir = join(home, "skills", "clean-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: clean-skill\ndescription: Use when testing doctor --fix.\n---\n\nSteps.\n",
    );
    chmodSync(join(home, "skills"), 0o755);
    chmodSync(skillDir, 0o755);
    chmodSync(join(skillDir, "SKILL.md"), 0o644);

    // Before --fix: guardrails warns and skills fails/warns.
    const before = await runDoctor(baseOptions(home));
    expect(byId(before, "guardrails").status).toBe("warn");
    expect(byId(before, "skills").status).toBe("fail");

    // Run `herald doctor --fix --json` through CLI.
    let stdout = "";
    let stderr = "";
    const io: CliIO = {
      stdout: { write: (s: string) => { stdout += s; return true; } } as unknown as NodeJS.WriteStream,
      stderr: { write: (s: string) => { stderr += s; return true; } } as unknown as NodeJS.WriteStream,
      stdin: {} as unknown as NodeJS.ReadableStream,
      env: { HOME: home, PATH: "/fake/bin" },
      cwd: home,
      platform: "darwin",
      doctorDeps: baseOptions(home),
    };
    const exitCode = await runCli(["--home", home, "doctor", "--fix", "--json"], io);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const payload = JSON.parse(stdout) as {
      ok: boolean;
      fixed: boolean;
      actions: string[];
      checks: Array<{ id: string; status: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.fixed).toBe(true);
    expect(payload.actions.some((a) => a.includes("skills/"))).toBe(true);
    expect(payload.actions.some((a) => a.includes("rm -rf /"))).toBe(true);
    expect(payload.checks.find((c) => c.id === "guardrails")?.status).toBe("ok");
    expect(payload.checks.find((c) => c.id === "skills")?.status).toBe("ok");

    // Verify permissions on disk and migrated config.json.
    expect(statSync(join(home, "skills")).mode & 0o777).toBe(0o700);
    expect(statSync(skillDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(skillDir, "SKILL.md")).mode & 0o777).toBe(0o600);
    const updatedCfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      guardrails: { requireApprovalPatterns: string[] };
    };
    expect(updatedCfg.guardrails.requireApprovalPatterns).not.toContain(LEGACY_BROAD_RM_RF_PATTERN);
    expect(updatedCfg.guardrails.requireApprovalPatterns).toContain(DESTRUCTIVE_RM_RF_PATTERN);
  });
});

describe("doctor battery / preventSleep warning", () => {
  test('emits a non-blocking warning when preventSleep is "always" on battery power', async () => {
    const home = makeHome({ runtime: { preventSleep: "always", lowBatterySleepPct: 15 } });
    const result = await runDoctor(
      baseOptions(home, {
        readBatteryStatus: () => ({ onBattery: true, percent: 48 }),
      }),
    );
    expect(result.ok).toBe(true);
    const check = byId(result, "sleep-battery");
    expect(check.status).toBe("warn");
    expect(check.summary).toContain('preventSleep is "always"');
    expect(check.summary).toContain("48%");
    expect(check.fix).toContain("while-busy");
    expect(check.fix).toContain("AC");
  });

  test('does not warn when preventSleep is "always" on AC power or desktop (null battery)', async () => {
    const home = makeHome({ runtime: { preventSleep: "always" } });

    const onAc = await runDoctor(
      baseOptions(home, {
        readBatteryStatus: () => ({ onBattery: false, percent: 90 }),
      }),
    );
    expect(onAc.checks.some((c) => c.id === "sleep-battery")).toBe(false);
    expect(onAc.ok).toBe(true);

    const desktop = await runDoctor(
      baseOptions(home, {
        readBatteryStatus: () => null,
      }),
    );
    expect(desktop.checks.some((c) => c.id === "sleep-battery")).toBe(false);
    expect(desktop.ok).toBe(true);
  });

  test('does not warn when preventSleep is "while-busy" or "off" even on battery', async () => {
    for (const mode of ["while-busy", "off"] as const) {
      const home = makeHome({ runtime: { preventSleep: mode } });
      let probed = false;
      const result = await runDoctor(
        baseOptions(home, {
          readBatteryStatus: () => {
            probed = true;
            return { onBattery: true, percent: 30 };
          },
        }),
      );
      expect(probed).toBe(false);
      expect(result.checks.some((c) => c.id === "sleep-battery")).toBe(false);
      expect(result.ok).toBe(true);
    }
  });
});
