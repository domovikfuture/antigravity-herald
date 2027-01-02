import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  appConfigSchema,
  ConfigError,
  DEFAULT_REQUIRE_APPROVAL_PATTERNS,
  DESTRUCTIVE_RM_RF_PATTERN,
  LEGACY_BROAD_RM_RF_PATTERN,
  defaultHomeDir,
  ensureSecureFile,
  ensureUserDirs,
  loadConfig,
  DEFAULT_HUB_WAKE_ON,
  HUB_WAKE_EVENTS,
  MCP_ROLES,
  mcpServerConfigSchema,
  parseEnvFile,
} from "../src/config";
import { collectJobProblems } from "../src/cron/scheduler";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig", () => {
  test("loads valid config.json + .env defaults with maxInProgress=1", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        profile: "work",
        wsPort: 47310,
        telegram: { allowedUserIds: [111] },
        models: {
          hub: "gemini-4-hydrogen-low",
          worker: "gemini-4-hydrogen-medium",
          complexWorker: "gemini-4-hydrogen-high",
          judge: "gemini-4-hydrogen-medium",
        },
        execution: { mode: "gated", maxJudgeRounds: 2 },
        projects: [],
      }),
    );
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=bot_secret_123\n");
    const loaded = loadConfig(dir);
    expect(loaded.config.runtime.maxInProgress).toBe(1);
    expect(loaded.secrets.TELEGRAM_BOT_TOKEN).toBe("bot_secret_123");
    expect(loaded.homeDir).toBe(dir);
  });

  test("telegram media defaults appear in the parsed config (spec §10)", () => {
    const parsed = appConfigSchema.parse({});
    expect(parsed.telegram).toEqual({
      allowedUserIds: [],
      maxAttachmentBytes: 20_000_000,
      maxInboundBytes: 20_000_000,
      longMessages: "chunk",
      verbosity: "normal",
      language: "en",
    });
  });

  test("rejects telegram.maxAttachmentBytes above the Bot API ceiling", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ telegram: { maxAttachmentBytes: 50_000_000 } }),
    );
    expect(() => loadConfig(dir)).toThrow(ConfigError);
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("telegram.maxAttachmentBytes");
    }
  });

  test("rejects an unknown telegram.longMessages value", () => {
    let issuePath = "";
    const result = appConfigSchema.safeParse({ telegram: { longMessages: "pdf" } });
    expect(result.success).toBe(false);
    if (!result.success) {
      issuePath = result.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
    }
    expect(issuePath).toContain("longMessages");
  });

  test("existing configs without the telegram media keys load unchanged", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ telegram: { allowedUserIds: [7] } }),
    );
    const { config } = loadConfig(dir);
    expect(config.telegram.allowedUserIds).toEqual([7]);
    expect(config.telegram.maxAttachmentBytes).toBe(20_000_000);
    expect(config.telegram.maxInboundBytes).toBe(20_000_000);
    expect(config.telegram.longMessages).toBe("chunk");
    expect(config.telegram.verbosity).toBe("normal");
    expect(config.telegram.language).toBe("en");
  });

  test("telegram.language accepts all 11 supported locales and rejects unknown values", () => {
    const expected = ["en", "ru", "es", "de", "fr", "it", "pt", "nl", "pl", "zh-cn", "zh-tw"] as const;
    for (const language of expected) {
      const parsed = appConfigSchema.parse({ telegram: { language } });
      expect(parsed.telegram.language).toBe(language);
    }
    const invalid = appConfigSchema.safeParse({ telegram: { language: "jp" } });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      const issuePaths = invalid.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
      expect(issuePaths).toContain("telegram.language");
    }
  });

  test("telegram.verbosity accepts quiet, normal, verbose and rejects unknown values", () => {
    for (const verbosity of ["quiet", "normal", "verbose"] as const) {
      const parsed = appConfigSchema.parse({ telegram: { verbosity } });
      expect(parsed.telegram.verbosity).toBe(verbosity);
    }
    const invalid = appConfigSchema.safeParse({ telegram: { verbosity: "loud" } });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      const issuePaths = invalid.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
      expect(issuePaths).toContain("telegram.verbosity");
    }
  });

  test("runtime.lowBatterySleepPct defaults to 15, accepts 0..50 integers, and rejects out-of-range or non-integer values", () => {
    expect(appConfigSchema.parse({}).runtime.lowBatterySleepPct).toBe(15);
    expect(appConfigSchema.parse({ runtime: { lowBatterySleepPct: 0 } }).runtime.lowBatterySleepPct).toBe(0);
    expect(appConfigSchema.parse({ runtime: { lowBatterySleepPct: 25 } }).runtime.lowBatterySleepPct).toBe(25);
    expect(appConfigSchema.parse({ runtime: { lowBatterySleepPct: 50 } }).runtime.lowBatterySleepPct).toBe(50);

    for (const bad of [-1, 51, 15.5, "15", null]) {
      const res = appConfigSchema.safeParse({ runtime: { lowBatterySleepPct: bad } });
      expect(res.success).toBe(false);
      if (!res.success) {
        const issuePaths = res.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
        expect(issuePaths).toContain("runtime.lowBatterySleepPct");
      }
    }
  });

  test("applies spec defaults for models, execution, guardrails, projects, cronJobs", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ profile: "work" }));
    const { config } = loadConfig(dir);
    expect(config.profile).toBe("work");
    expect(config.wsPort).toBe(47310);
    expect(config.telegram.allowedUserIds).toEqual([]);
    expect(config.models.hub).toBe("");
    expect(config.models.worker).toBe("");
    expect(config.models.complexWorker).toBe("");
    expect(config.models.judge).toBe("");
    expect(config.runtime).toEqual({
      maxInProgress: 1,
      maxTasksPerDay: 0,
      quotaFloorPct: 0,
      preventSleep: "off",
      lowBatterySleepPct: 15,
      acpIdleTimeoutSec: 900,
      taskTimeoutSec: 3600,
      workerInactivityTimeoutSec: 600,
      approvalTimeoutSec: 1800,
      quotaBackoffSec: 900,
      scriptTimeoutSec: 300,
      worktreeRetentionHours: 48,
    });
    expect(config.execution).toEqual({ mode: "gated", maxJudgeRounds: 2, finalizerCommand: "" });
    expect(config.guardrails.autoAllowReadInsideWorkspace).toBe(true);
    expect(config.guardrails.autoAllowSafeTools).toEqual(["read_file", "grep_search", "find_by_name"]);
    expect(config.guardrails.requireApprovalPatterns).toContain("git\\s+push.*\\b(main|master)\\b");
    expect(config.guardrails.requireApprovalPatterns).toContain(DESTRUCTIVE_RM_RF_PATTERN);
    expect(config.guardrails.requireApprovalPatterns).not.toContain(LEGACY_BROAD_RM_RF_PATTERN);
    expect(DEFAULT_REQUIRE_APPROVAL_PATTERNS).toContain(DESTRUCTIVE_RM_RF_PATTERN);
    expect(config.guardrails.denyPatterns).toContain("--no-verify");
    expect(config.projects).toEqual([]);
    expect(config.cronJobs).toEqual([]);
  });

  test("validates guardrail patterns as regexes (invalid pattern fails at load)", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ guardrails: { denyPatterns: ["([bad"] } }),
    );
    expect(() => loadConfig(dir)).toThrow(ConfigError);
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("guardrails.denyPatterns");
    }
  });

  test("project entry defaults name to slug and defaultBranch to main", () => {
    const parsed = appConfigSchema.parse({
      projects: [{ slug: "my-app", paths: ["/tmp/repo"] }],
    });
    expect(parsed.projects[0]?.name).toBe("my-app");
    expect(parsed.projects[0]?.defaultBranch).toBe("main");
    expect(parsed.projects[0]?.workflowFile).toBeUndefined();
  });

  test("cronJobs preliminary shape accepts cron or intervalSec", () => {
    const parsed = appConfigSchema.parse({
      cronJobs: [
        { id: "nightly", cron: "0 3 * * *", timezone: "UTC", prompt: "check" },
        { id: "often", intervalSec: 300, monitorCommand: "echo hi" },
      ],
    });
    expect(parsed.cronJobs).toHaveLength(2);
  });

  test("rejects invalid schema and reports the Zod issue path", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ wsPort: 99999 }));
    expect(() => loadConfig(dir)).toThrow(ConfigError);
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("wsPort");
    }
  });

  test("throws ConfigError for invalid JSON and for missing file, with hint", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), "{ not json");
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("config.json");
      expect((err as ConfigError).message).toContain("herald init");
    }

    const missing = makeTempHome();
    try {
      loadConfig(missing);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("config.json");
      expect((err as ConfigError).message).toContain("herald init");
    }
  });

  test("missing .env yields empty secrets", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({}));
    const { secrets } = loadConfig(dir);
    expect(secrets).toEqual({});
  });

  test("picks up DAEMON_TOKEN from daemon.token and not when the file is absent", () => {
    const withToken = makeTempHome();
    writeFileSync(join(withToken, "config.json"), JSON.stringify({}));
    writeFileSync(join(withToken, "daemon.token"), `  tok_${randomBytes(8).toString("hex")}  \n`);
    const loaded = loadConfig(withToken);
    expect(loaded.secrets.DAEMON_TOKEN).toMatch(/^tok_[0-9a-f]{16}$/);

    const withoutToken = makeTempHome();
    writeFileSync(join(withoutToken, "config.json"), JSON.stringify({}));
    expect(loadConfig(withoutToken).secrets.DAEMON_TOKEN).toBeUndefined();
  });

  test("does not create any files or dirs (read-only)", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({}));
    loadConfig(dir);
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(existsSync(join(dir, "daemon.token"))).toBe(false);
    expect(existsSync(join(dir, "workflows"))).toBe(false);
    expect(existsSync(join(dir, "scripts"))).toBe(false);
    expect(existsSync(join(dir, "logs"))).toBe(false);
  });
});

describe("defaultHomeDir", () => {
  test("honors a trimmed, non-empty HERALD_HOME and falls back to ~/.herald", () => {
    const previous = process.env.HERALD_HOME;
    try {
      process.env.HERALD_HOME = "   /tmp/agy-custom-home   ";
      expect(defaultHomeDir()).toBe("/tmp/agy-custom-home");
      process.env.HERALD_HOME = "   ";
      expect(defaultHomeDir()).toBe(join(homedir(), ".herald"));
    } finally {
      if (previous === undefined) {
        delete process.env.HERALD_HOME;
      } else {
        process.env.HERALD_HOME = previous;
      }
    }
  });
});

describe("parseEnvFile", () => {
  test("parses plain, quoted (single and double) and export-prefixed lines", () => {
    const content = [
      "PLAIN=hello",
      "SINGLE='quoted value'",
      'DOUBLE="double value"',
      "export EXPORTED=yes",
      "  SPACED =  trimmed value  ",
      "",
      "# a comment",
      "   # indented comment",
    ].join("\n");
    const env = parseEnvFile(content);
    expect(env.PLAIN).toBe("hello");
    expect(env.SINGLE).toBe("quoted value");
    expect(env.DOUBLE).toBe("double value");
    expect(env.EXPORTED).toBe("yes");
    expect(env.SPACED).toBe("trimmed value");
    expect(Object.keys(env)).toEqual(["PLAIN", "SINGLE", "DOUBLE", "EXPORTED", "SPACED"]);
  });

  test("does not expand variables and keeps values containing =", () => {
    const env = parseEnvFile("A=$B\nC=a=b=c\n");
    expect(env.A).toBe("$B");
    expect(env.C).toBe("a=b=c");
  });

  test("throws ConfigError mentioning the 1-based line number for malformed lines", () => {
    expect(() => parseEnvFile("GOOD=1\nBROKEN LINE\n")).toThrow(ConfigError);
    try {
      parseEnvFile("GOOD=1\nBROKEN LINE\n");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("line 2");
    }
  });
});

describe("ensureSecureFile", () => {
  test("creates a missing file with mode 0600 and the given content", () => {
    const dir = makeTempHome();
    const file = join(dir, "new-secret");
    ensureSecureFile(file, "content-here");
    expect(readFileSync(file, "utf8")).toBe("content-here");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("never overwrites existing content and tightens 0644 to 0600", () => {
    const dir = makeTempHome();
    const file = join(dir, "existing-secret");
    writeFileSync(file, "original");
    chmodSync(file, 0o644);
    ensureSecureFile(file, "should-not-replace");
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("tightens group/other readable 0640 files too", () => {
    const dir = makeTempHome();
    const file = join(dir, "group-secret");
    writeFileSync(file, "x");
    chmodSync(file, 0o640);
    ensureSecureFile(file, "y");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("ensureUserDirs", () => {
  test("creates homeDir, workflows, scripts, logs, tmp, skills, .env and daemon.token (0600)", () => {
    const home = makeTempHome();
    ensureUserDirs(home);
    for (const sub of ["workflows", "scripts", "logs", "tmp"]) {
      expect(existsSync(join(home, sub))).toBe(true);
      expect(statSync(join(home, sub)).isDirectory()).toBe(true);
    }
    expect(readFileSync(join(home, ".env"), "utf8")).toBe("");
    expect(statSync(join(home, ".env")).mode & 0o777).toBe(0o600);
    const tokenFile = join(home, "daemon.token");
    expect(readFileSync(tokenFile, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    // Idempotent: re-running keeps the token and content.
    const tokenBefore = readFileSync(tokenFile, "utf8");
    ensureUserDirs(home);
    expect(readFileSync(tokenFile, "utf8")).toBe(tokenBefore);
  });

  test("tightens a pre-existing loose daemon.token without overwriting content", () => {
    const home = makeTempHome();
    const tokenFile = join(home, "daemon.token");
    writeFileSync(tokenFile, "keep-me", { mode: 0o644 });
    chmodSync(tokenFile, 0o644);
    ensureUserDirs(home);
    expect(readFileSync(tokenFile, "utf8")).toBe("keep-me");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });

  test("creates the skills directory with mode 0700 and tightens a pre-existing loose one", () => {
    const home = makeTempHome();
    ensureUserDirs(home);
    const skillsDir = join(home, "skills");
    expect(existsSync(skillsDir)).toBe(true);
    expect(statSync(skillsDir).isDirectory()).toBe(true);
    expect(statSync(skillsDir).mode & 0o777).toBe(0o700);

    // Idempotent: re-running keeps content and tightens a loose dir to 0700.
    writeFileSync(join(skillsDir, "keep-me.txt"), "content");
    chmodSync(skillsDir, 0o755);
    ensureUserDirs(home);
    expect(readFileSync(join(skillsDir, "keep-me.txt"), "utf8")).toBe("content");
    expect(statSync(skillsDir).mode & 0o777).toBe(0o700);
  });

  test("creates inbox/ with mode 0700 and tightens a pre-existing loose one (spec §3.4)", () => {
    const home = makeTempHome();
    ensureUserDirs(home);
    const inbox = join(home, "inbox");
    expect(existsSync(inbox)).toBe(true);
    expect(statSync(inbox).isDirectory()).toBe(true);
    expect(statSync(inbox).mode & 0o777).toBe(0o700);

    // Idempotent: re-running keeps content and tightens a loose dir to 0700.
    writeFileSync(join(inbox, "keep-me.txt"), "content");
    chmodSync(inbox, 0o755);
    ensureUserDirs(home);
    expect(readFileSync(join(inbox, "keep-me.txt"), "utf8")).toBe("content");
    expect(statSync(inbox).mode & 0o777).toBe(0o700);
  });

  test("creates hooks/ with mode 0700 and tightens a pre-existing loose one (spec §6)", () => {
    const home = makeTempHome();
    ensureUserDirs(home);
    const hooksDir = join(home, "hooks");
    expect(existsSync(hooksDir)).toBe(true);
    expect(statSync(hooksDir).isDirectory()).toBe(true);
    expect(statSync(hooksDir).mode & 0o777).toBe(0o700);

    // Idempotent: re-running keeps content and tightens a loose dir to 0700.
    writeFileSync(join(hooksDir, "keep-me"), "content");
    chmodSync(hooksDir, 0o755);
    ensureUserDirs(home);
    expect(readFileSync(join(hooksDir, "keep-me"), "utf8")).toBe("content");
    expect(statSync(hooksDir).mode & 0o777).toBe(0o700);
  });

  test("defaults to defaultHomeDir()", () => {
    expect(typeof defaultHomeDir()).toBe("string");
    expect(defaultHomeDir().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle event hooks config (chat-ops spec §6)
// ---------------------------------------------------------------------------

describe("hooks config", () => {
  test("appConfigSchema.parse({}) applies hooks defaults", () => {
    expect(appConfigSchema.parse({}).hooks).toEqual({ enabled: true, timeoutSec: 30 });
  });

  test("explicit hooks values are kept", () => {
    const parsed = appConfigSchema.parse({ hooks: { enabled: false, timeoutSec: 5 } });
    expect(parsed.hooks).toEqual({ enabled: false, timeoutSec: 5 });
  });

  test("rejects hooks.timeoutSec 0 and 1.5 with issue paths naming hooks.timeoutSec", () => {
    for (const timeoutSec of [0, 1.5]) {
      let issuePath = "";
      const result = appConfigSchema.safeParse({ hooks: { timeoutSec } });
      expect(result.success).toBe(false);
      if (!result.success) {
        issuePath = result.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
      }
      expect(issuePath).toContain("hooks.timeoutSec");
    }
  });

  test("rejects hooks.enabled \"yes\" and a non-object hooks value", () => {
    expect(() => appConfigSchema.parse({ hooks: { enabled: "yes" } })).toThrow();
    expect(() => appConfigSchema.parse({ hooks: "x" })).toThrow();
  });

  test("loadConfig rejects hooks.timeoutSec 0 with a ConfigError naming hooks.timeoutSec", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ hooks: { timeoutSec: 0 } }));
    expect(() => loadConfig(dir)).toThrow(ConfigError);
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("hooks.timeoutSec");
    }
  });
});

// ---------------------------------------------------------------------------
// Persona and memory files (chat-ops spec §7, §10)
// ---------------------------------------------------------------------------

describe("memory config", () => {
  test("appConfigSchema.parse({}) applies the memory.*MaxChars defaults (spec §7 table, memory-facts §4)", () => {
    expect(appConfigSchema.parse({}).memory).toEqual({
      soulMaxChars: 1500,
      userMaxChars: 2500,
      memoryMaxChars: 2500,
      projectMaxChars: 1500,
      consolidateTimeoutSec: 120,
      autoConsolidate: true,
    });
  });

  test("explicit memory values are kept and partial objects fill the rest", () => {
    expect(appConfigSchema.parse({ memory: { soulMaxChars: 900 } }).memory).toEqual({
      soulMaxChars: 900,
      userMaxChars: 2500,
      memoryMaxChars: 2500,
      projectMaxChars: 1500,
      consolidateTimeoutSec: 120,
      autoConsolidate: true,
    });
    expect(
      appConfigSchema.parse({ memory: { soulMaxChars: 1, userMaxChars: 2, memoryMaxChars: 3, projectMaxChars: 700 } })
        .memory,
    ).toEqual({
      soulMaxChars: 1,
      userMaxChars: 2,
      memoryMaxChars: 3,
      projectMaxChars: 700,
      consolidateTimeoutSec: 120,
      autoConsolidate: true,
    });
  });

  test("memory.autoConsolidate defaults to true, accepts booleans, and rejects non-booleans", () => {
    expect(appConfigSchema.parse({}).memory.autoConsolidate).toBe(true);
    expect(appConfigSchema.parse({ memory: { autoConsolidate: false } }).memory.autoConsolidate).toBe(false);
    expect(appConfigSchema.parse({ memory: { autoConsolidate: true } }).memory.autoConsolidate).toBe(true);
    for (const value of ["true", "false", 1, 0, null]) {
      const result = appConfigSchema.safeParse({ memory: { autoConsolidate: value } });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((issue) => issue.path.map(String).join("."))).toContain("memory.autoConsolidate");
      }
    }
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ memory: { projectMaxChars: 1200 } }));
    expect(loadConfig(dir).config.memory.autoConsolidate).toBe(true);
  });

  // Task 30: the consolidation session bound (memory-facts spec §4).
  test("memory.consolidateTimeoutSec defaults to 120 and must be a positive integer", () => {
    expect(appConfigSchema.parse({}).memory.consolidateTimeoutSec).toBe(120);
    expect(appConfigSchema.parse({ memory: { consolidateTimeoutSec: 45 } }).memory.consolidateTimeoutSec).toBe(45);
    for (const value of [0, -1, 1.5, "120"]) {
      const result = appConfigSchema.safeParse({ memory: { consolidateTimeoutSec: value } });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((issue) => issue.path.map(String).join("."))).toContain("memory.consolidateTimeoutSec");
      }
    }
  });

  test("rejects zero, fractional and non-numeric limits with issue paths naming memory.<key>", () => {
    for (const key of ["soulMaxChars", "userMaxChars", "memoryMaxChars", "projectMaxChars"]) {
      for (const value of [0, 1.5, "1500"]) {
        let issuePath = "";
        const result = appConfigSchema.safeParse({ memory: { [key]: value } });
        expect(result.success).toBe(false);
        if (!result.success) {
          issuePath = result.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
        }
        expect(issuePath).toContain(`memory.${key}`);
      }
    }
    expect(() => appConfigSchema.parse({ memory: "x" })).toThrow();
  });

  test("loadConfig rejects memory.userMaxChars 0 with a ConfigError naming memory.userMaxChars", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ memory: { userMaxChars: 0 } }));
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("memory.userMaxChars");
    }
  });
});

describe("skills config", () => {
  test("appConfigSchema.parse({}) applies every skills default exactly", () => {
    const parsed = appConfigSchema.parse({});
    expect(parsed.skills).toEqual({
      enabled: true,
      autoLearn: "auto",
      reflectOn: ["done", "failed", "blocked"],
      reflectorTimeoutSec: 180,
      maxLessonsPerTask: 2,
      maxIndexChars: 6000,
      maxSkillBytes: 16384,
      maxDirBytes: 1048576,
      disabled: [],
      forbiddenPatterns: [],
      curator: {
        enabled: true,
        intervalHours: 24,
        minIdleMinutes: 10,
        staleAfterDays: 30,
        archiveAfterDays: 90,
        consolidate: true,
        consolidateMinSkills: 4,
      },
    });
    expect(parsed.models.reflector).toBe("");
    expect(parsed.models.curator).toBe("");
  });

  test("project.skillsRepo defaults to read and keeps explicit off|read|write", () => {
    const defaulted = appConfigSchema.parse({ projects: [{ slug: "a", paths: ["/tmp/a"] }] });
    expect(defaulted.projects[0]?.skillsRepo).toBe("read");

    const explicit = appConfigSchema.parse({
      projects: [
        { slug: "a", paths: ["/tmp/a"], skillsRepo: "off" },
        { slug: "b", paths: ["/tmp/b"], skillsRepo: "read" },
        { slug: "c", paths: ["/tmp/c"], skillsRepo: "write" },
      ],
    });
    expect(explicit.projects.map((project) => project.skillsRepo)).toEqual(["off", "read", "write"]);
  });

  test("rejects skillsRepo: 'nope' with an issue path containing skillsRepo", () => {
    let issuePath = "";
    const result = appConfigSchema.safeParse({
      projects: [{ slug: "a", paths: ["/tmp/a"], skillsRepo: "nope" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      issuePath = result.error.issues.map((issue) => issue.path.map(String).join(".")).join(";");
    }
    expect(issuePath).toContain("skillsRepo");
  });

  test("loadConfig rejects an invalid skills.forbiddenPatterns regex naming the path", () => {
    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ skills: { forbiddenPatterns: ["([bad"] } }));
    expect(() => loadConfig(dir)).toThrow(ConfigError);
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("skills.forbiddenPatterns");
    }
  });

  test("both example configs still parse and their projects get skillsRepo read", () => {
    const examplesDir = join(import.meta.dir, "..", "examples");
    for (const name of ["personal-direct.config.json", "work-pr-gated.config.json"]) {
      const raw = readFileSync(join(examplesDir, name), "utf8");
      const parsed = appConfigSchema.parse(JSON.parse(raw));
      expect(parsed.projects.length).toBeGreaterThan(0);
      for (const project of parsed.projects) {
        expect(project.skillsRepo).toBe("read");
      }

      const home = makeTempHome();
      writeFileSync(join(home, "config.json"), raw);
      const loaded = loadConfig(home);
      expect(loaded.config.projects.length).toBe(parsed.projects.length);
      for (const project of loaded.config.projects) {
        expect(project.skillsRepo).toBe("read");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Script-only cron jobs + scriptTimeoutSec (chat-ops spec §10, §4.1)
// ---------------------------------------------------------------------------

describe("cron script jobs and scriptTimeoutSec (chat-ops spec §10/§4.1)", () => {
  test("a job with scriptCommand + deliver + paused parses and keeps the values", () => {
    const parsed = appConfigSchema.parse({
      cronJobs: [{ id: "disk", intervalSec: 60, scriptCommand: "df -h /", deliver: "on-change", paused: false }],
    });
    expect(parsed.cronJobs[0]).toEqual({
      id: "disk",
      intervalSec: 60,
      scriptCommand: "df -h /",
      deliver: "on-change",
      paused: false,
    });
  });

  test("deliver: \"sometimes\" is rejected by loadConfig (ConfigError)", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ cronJobs: [{ id: "bad", intervalSec: 60, scriptCommand: "true", deliver: "sometimes" }] }),
    );
    expect(() => loadConfig(dir)).toThrow(ConfigError);
  });

  test("runtime.scriptTimeoutSec defaults to 300 and keeps a configured value; 0 is rejected", () => {
    expect(appConfigSchema.parse({}).runtime.scriptTimeoutSec).toBe(300);
    expect(appConfigSchema.parse({ runtime: { scriptTimeoutSec: 42 } }).runtime.scriptTimeoutSec).toBe(42);
    expect(() => appConfigSchema.parse({ runtime: { scriptTimeoutSec: 0 } })).toThrow();
  });

  test("runtime.workerInactivityTimeoutSec defaults to 600, accepts 0 and positive integers, and rejects invalid values", () => {
    expect(appConfigSchema.parse({}).runtime.workerInactivityTimeoutSec).toBe(600);
    expect(appConfigSchema.parse({ runtime: { workerInactivityTimeoutSec: 0 } }).runtime.workerInactivityTimeoutSec).toBe(0);
    expect(appConfigSchema.parse({ runtime: { workerInactivityTimeoutSec: 120 } }).runtime.workerInactivityTimeoutSec).toBe(120);

    for (const bad of [-1, 1.5, "600"]) {
      const result = appConfigSchema.safeParse({ runtime: { workerInactivityTimeoutSec: bad } });
      expect(result.success).toBe(false);
      if (!result.success) {
        const paths = result.error.issues.map((issue) => issue.path.map(String).join("."));
        expect(paths).toContain("runtime.workerInactivityTimeoutSec");
      }
    }

    const dir = makeTempHome();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ runtime: { workerInactivityTimeoutSec: -5 } }));
    try {
      loadConfig(dir);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain("runtime.workerInactivityTimeoutSec");
    }
  });

  test("collectJobProblems validates the job-kind rule, deliver pairing and non-empty scriptCommand", () => {
    const jobs = (list: Record<string, unknown>[]): ReturnType<typeof collectJobProblems> =>
      collectJobProblems(list as never[]);

    // Zero kinds -> the "specify" message.
    expect(jobs([{ id: "empty", intervalSec: 60 }])).toEqual([
      'job "empty": specify monitorCommand, prompt or scriptCommand',
    ]);
    // Existing behaviour kept: a monitor job MAY carry a prompt (the agent
    // instruction for the changed-output turn), and a prompt alone is a job.
    expect(jobs([{ id: "monitor", intervalSec: 60, monitorCommand: "a", prompt: "b" }])).toEqual([]);
    expect(jobs([{ id: "prompt", intervalSec: 60, prompt: "b" }])).toEqual([]);
    // scriptCommand is exclusive with the other two kinds.
    expect(jobs([{ id: "sp", intervalSec: 60, scriptCommand: "x", prompt: "b" }])).toEqual([
      'job "sp": scriptCommand cannot be combined with monitorCommand or prompt',
    ]);
    expect(jobs([{ id: "sm", intervalSec: 60, scriptCommand: "x", monitorCommand: "a" }])).toEqual([
      'job "sm": scriptCommand cannot be combined with monitorCommand or prompt',
    ]);
    // deliver without scriptCommand.
    expect(jobs([{ id: "d", intervalSec: 60, monitorCommand: "a", deliver: "always" }])).toEqual([
      'job "d": deliver is only valid together with scriptCommand',
    ]);
    // Whitespace-only scriptCommand (still counts as the script kind, so only
    // the non-empty problem is reported).
    expect(jobs([{ id: "w", intervalSec: 60, scriptCommand: "   " }])).toEqual([
      'job "w": scriptCommand must be non-empty when present',
    ]);
    // A valid script job has no problems (deliver + paused are fine).
    expect(jobs([{ id: "ok", intervalSec: 60, scriptCommand: "echo hi", deliver: "failure", paused: true }])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// cronJobs[].project — a job may name a project (memory-facts II spec §4.2,
// §5): its prompt jobs then get that project's facts appendix. The scheduler
// slice is tested in test/cron.test.ts; this is the schema side only.
// ---------------------------------------------------------------------------

describe("cronJobs[].project (memory-facts II spec §4.2)", () => {
  test("a job may name a project; the value is kept verbatim and the key is absent otherwise", () => {
    const parsed = appConfigSchema.parse({
      cronJobs: [
        { id: "brief", intervalSec: 60, project: "demo", prompt: "ping" },
        { id: "plain", intervalSec: 60, prompt: "ping" },
      ],
    });
    expect(parsed.cronJobs[0]).toEqual({ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" });
    expect(parsed.cronJobs[1]).toEqual({ id: "plain", intervalSec: 60, prompt: "ping" });
    expect(parsed.cronJobs[1]).not.toHaveProperty("project");
  });

  test("a non-string project is rejected by the schema (loadConfig: ConfigError)", () => {
    expect(() => appConfigSchema.parse({ cronJobs: [{ id: "bad", intervalSec: 60, project: 42, prompt: "ping" }] })).toThrow();
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ cronJobs: [{ id: "bad", intervalSec: 60, project: ["demo"], prompt: "ping" }] }),
    );
    expect(() => loadConfig(dir)).toThrow(ConfigError);
  });
});

// ---------------------------------------------------------------------------
// MCP server config schema (mcpServers at profile and project level)
// ---------------------------------------------------------------------------

describe("mcpServers config", () => {
  test("MCP_ROLES exports hub, worker, judge and appConfigSchema defaults mcpServers to []", () => {
    expect(MCP_ROLES).toEqual(["hub", "worker", "judge"]);
    const parsed = appConfigSchema.parse({});
    expect(parsed.mcpServers).toEqual([]);
  });

  test("projectSchema omits mcpServers by default and accepts valid overrides", () => {
    const withoutOverride = appConfigSchema.parse({
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    expect(withoutOverride.projects[0]?.mcpServers).toBeUndefined();

    const withOverride = appConfigSchema.parse({
      projects: [
        {
          slug: "demo",
          paths: ["/tmp/demo"],
          mcpServers: [
            { name: "remote", type: "http", url: "http://127.0.0.1:0/mcp", enabled: false },
          ],
        },
      ],
    });
    expect(withOverride.projects[0]?.mcpServers).toEqual([
      {
        name: "remote",
        type: "http",
        url: "http://127.0.0.1:0/mcp",
        headers: {},
        enabled: false,
        roles: ["hub", "worker"],
      },
    ]);
  });

  test("parses valid stdio, http, and sse entries with schema defaults", () => {
    const stdio = mcpServerConfigSchema.parse({
      name: "local.tools_1-a",
      type: "stdio",
      command: "/usr/bin/env",
    });
    expect(stdio).toEqual({
      name: "local.tools_1-a",
      type: "stdio",
      command: "/usr/bin/env",
      args: [],
      env: {},
      enabled: true,
      roles: ["hub", "worker"],
    });

    const http = mcpServerConfigSchema.parse({
      name: "api",
      type: "http",
      url: "https://example.com/mcp?key=${MCP_DEMO_KEY}",
      headers: { Authorization: "Bearer ${MCP_DEMO_KEY}" },
      roles: ["worker", "judge"],
    });
    expect(http).toEqual({
      name: "api",
      type: "http",
      url: "https://example.com/mcp?key=${MCP_DEMO_KEY}",
      headers: { Authorization: "Bearer ${MCP_DEMO_KEY}" },
      enabled: true,
      roles: ["worker", "judge"],
    });

    const sse = mcpServerConfigSchema.parse({
      name: "events",
      type: "sse",
      url: "http://127.0.0.1:0/mcp",
      enabled: false,
    });
    expect(sse).toEqual({
      name: "events",
      type: "sse",
      url: "http://127.0.0.1:0/mcp",
      headers: {},
      enabled: false,
      roles: ["hub", "worker"],
    });
  });

  test("rejects invalid name, role, transport, NUL/blank command, and non-http(s) URL", () => {
    for (const name of ["", "Upper", "-dash", "bad name", "bad/slash"]) {
      const res = mcpServerConfigSchema.safeParse({
        name,
        type: "stdio",
        command: "/usr/bin/env",
      });
      expect(res.success).toBe(false);
    }

    expect(
      mcpServerConfigSchema.safeParse({
        name: "ok",
        type: "stdio",
        command: "/usr/bin/env",
        roles: [],
      }).success,
    ).toBe(false);

    expect(
      mcpServerConfigSchema.safeParse({
        name: "ok",
        type: "stdio",
        command: "/usr/bin/env",
        roles: ["admin"],
      }).success,
    ).toBe(false);

    expect(
      mcpServerConfigSchema.safeParse({
        name: "ok",
        type: "ws",
        url: "http://127.0.0.1:0/mcp",
      }).success,
    ).toBe(false);

    for (const command of ["", "   ", "/usr/bin/env\0--bad"]) {
      expect(
        mcpServerConfigSchema.safeParse({
          name: "ok",
          type: "stdio",
          command,
        }).success,
      ).toBe(false);
    }

    for (const url of ["", "not-a-url", "ftp://example.com/mcp", "ws://127.0.0.1:0/mcp", "file:///etc/hosts"]) {
      expect(
        mcpServerConfigSchema.safeParse({
          name: "ok",
          type: "http",
          url,
        }).success,
      ).toBe(false);
      expect(
        mcpServerConfigSchema.safeParse({
          name: "ok",
          type: "sse",
          url,
        }).success,
      ).toBe(false);
    }
  });

  test("rejects duplicate MCP server names at profile level and inside a project", () => {
    const profileDup = appConfigSchema.safeParse({
      mcpServers: [
        { name: "dup", type: "stdio", command: "/usr/bin/env" },
        { name: "dup", type: "http", url: "http://127.0.0.1:0/mcp" },
      ],
    });
    expect(profileDup.success).toBe(false);
    if (!profileDup.success) {
      const paths = profileDup.error.issues.map((issue) => issue.path.map(String).join("."));
      expect(paths).toContain("mcpServers.1.name");
    }

    const projectDup = appConfigSchema.safeParse({
      projects: [
        {
          slug: "demo",
          paths: ["/tmp/demo"],
          mcpServers: [
            { name: "dup", type: "stdio", command: "/usr/bin/env" },
            { name: "dup", type: "sse", url: "http://127.0.0.1:0/mcp" },
          ],
        },
      ],
    });
    expect(projectDup.success).toBe(false);
    if (!projectDup.success) {
      const paths = projectDup.error.issues.map((issue) => issue.path.map(String).join("."));
      expect(paths).toContain("projects.0.mcpServers.1.name");
    }
  });

  test("allows same MCP server name across profile and project (override) or across two projects", () => {
    const parsed = appConfigSchema.parse({
      mcpServers: [{ name: "shared", type: "http", url: "http://127.0.0.1:0/mcp" }],
      projects: [
        {
          slug: "a",
          paths: ["/tmp/a"],
          mcpServers: [{ name: "shared", type: "http", url: "http://127.0.0.1:0/mcp", enabled: false }],
        },
        {
          slug: "b",
          paths: ["/tmp/b"],
          mcpServers: [{ name: "shared", type: "stdio", command: "/usr/bin/env" }],
        },
      ],
    });
    expect(parsed.mcpServers).toHaveLength(1);
    expect(parsed.projects[0]?.mcpServers).toHaveLength(1);
    expect(parsed.projects[1]?.mcpServers).toHaveLength(1);
  });

  test("loadConfig reports duplicate mcpServers via ConfigError", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        mcpServers: [
          { name: "same", type: "stdio", command: "/usr/bin/env" },
          { name: "same", type: "http", url: "http://127.0.0.1:0/mcp" },
        ],
      }),
    );
    expect(() => loadConfig(dir)).toThrow(ConfigError);
  });
});

// ---------------------------------------------------------------------------
// hub.wakeOn config
// ---------------------------------------------------------------------------

describe("hub.wakeOn config", () => {
  test("defaults to ['task_done', 'task_failed', 'wave_finished'] when hub is omitted", () => {
    expect(HUB_WAKE_EVENTS).toEqual(["task_done", "task_failed", "task_blocked", "wave_finished"]);
    expect(DEFAULT_HUB_WAKE_ON).toEqual(["task_done", "task_failed", "wave_finished"]);
    const parsed = appConfigSchema.parse({});
    expect(parsed.hub.wakeOn).toEqual(["task_done", "task_failed", "wave_finished"]);
  });

  test("accepts empty array (disable) and any subset of valid wake events", () => {
    expect(appConfigSchema.parse({ hub: { wakeOn: [] } }).hub.wakeOn).toEqual([]);
    expect(
      appConfigSchema.parse({ hub: { wakeOn: ["task_done", "task_failed", "task_blocked", "wave_finished"] } }).hub
        .wakeOn,
    ).toEqual(["task_done", "task_failed", "task_blocked", "wave_finished"]);
    expect(appConfigSchema.parse({ hub: { wakeOn: ["task_done"] } }).hub.wakeOn).toEqual(["task_done"]);
    expect(appConfigSchema.parse({ hub: { wakeOn: ["task_blocked"] } }).hub.wakeOn).toEqual(["task_blocked"]);
  });

  test("rejects unknown wakeOn event names with a clear issue path", () => {
    const res = appConfigSchema.safeParse({ hub: { wakeOn: ["task_cancelled"] } });
    expect(res.success).toBe(false);
    if (!res.success) {
      const paths = res.error.issues.map((issue) => issue.path.map(String).join("."));
      expect(paths).toContain("hub.wakeOn.0");
    }
  });

  test("loadConfig preserves defaults when config.json omits hub", () => {
    const dir = makeTempHome();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ projects: [{ slug: "demo", paths: [dir] }] }),
    );
    const loaded = loadConfig(dir);
    expect(loaded.config.hub.wakeOn).toEqual(["task_done", "task_failed", "wave_finished"]);
  });
});

describe("projects[].group schema", () => {
  test("accepts optional group string, trims whitespace, and omits it when absent", () => {
    const parsed = appConfigSchema.parse({
      projects: [
        { slug: "app-backend", paths: ["/tmp/app/backend"], group: "app" },
        { slug: "app-frontend", paths: ["/tmp/app/frontend"], group: "  app  " },
        { slug: "solo", paths: ["/tmp/solo"] },
      ],
    });
    expect(parsed.projects[0]?.group).toBe("app");
    expect(parsed.projects[1]?.group).toBe("app");
    expect(parsed.projects[2]?.group).toBeUndefined();
  });

  test("rejects blank or non-string group values with projects.<i>.group issue path", () => {
    for (const bad of ["", "   ", 123]) {
      const res = appConfigSchema.safeParse({
        projects: [{ slug: "app-backend", paths: ["/tmp/app/backend"], group: bad }],
      });
      expect(res.success).toBe(false);
      if (!res.success) {
        const paths = res.error.issues.map((issue) => issue.path.map(String).join("."));
        expect(paths).toContain("projects.0.group");
      }
    }
  });
});
