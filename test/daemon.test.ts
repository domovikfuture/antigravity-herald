import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "grammy";
import { appConfigSchema, readDaemonToken } from "../src/config";
import { ensureUserDirs } from "../src/config";
import {
  buildApprovalNeededPayload,
  buildApprovalResolvedPayload,
  buildCronFiredPayload,
  buildCronSchedulerDeps,
  buildCronSystemPromptAppend,
  buildDaemonStartedPayload,
  buildSkillEventPayload,
  buildTaskFinishedPayload,
  buildTaskRecoveredPayload,
  buildTaskStartedPayload,
  runDaemon,
} from "../src/daemon";
import type { createHookDispatcher } from "../src/hooks";
import type { ReflectionOutcome } from "../src/skills/learn";
import type { Lesson } from "../src/skills/apply";
import { CLI_VERSION } from "../src/version";
import { upgradePendingPath, writeUpgradePendingReceipt } from "../src/upgrade";
import { openDatabase } from "../src/db";
import { DEFAULT_CRON_SYSTEM_PROMPT_APPEND } from "../src/cron/scheduler";
import type { MemoryFiles } from "../src/memory";
import type { AgentRunner, AgyAcpRunner, AgyAcpRunnerOptions } from "../src/acp/runner";
import { WarmSupervisorPool, type WarmSupervisorPoolOptions } from "../src/acp/supervisor";
import type { KanbanDispatcher } from "../src/kanban/dispatcher";
import type { HubOrchestrator } from "../src/hub/orchestrator";
import { CronScheduler, type CronSchedulerDeps } from "../src/cron/scheduler";
import { loadConfig } from "../src/config";
import { mutateConfig } from "../src/config-store";
import type { CronControl } from "../src/cron/manager";
import type { ConfigReloadResult, CronReloadResult, WsServerMeta } from "../src/channels/ws-server";
import { blockTask, createTask, completeTask, failTask, getTask, listMessagesSince, listTaskEvents, appendMessage } from "../src/kanban/state";
import { CuratorScheduler, type CuratorSchedulerDeps } from "../src/skills/curator";
import { recordUsage } from "../src/skills/usage";
import type { TelegramChannel } from "../src/channels/telegram";
import type { TaskRecord } from "../src/kanban/state";
import type { AcpTurnResult, SendPromptOptions, StartSessionOptions, StartSessionResult } from "../src/acp/runner";
import type * as acp from "@agentclientprotocol/sdk";
import { existsSync, readFileSync } from "node:fs";

// Regression tests for the judge finding on Task 8: a startup failure after
// `dispatcher.start()` must tear down everything that was already started
// (same order as the shutdown path) instead of leaking a running poll loop.
// Fully offline: every external service is a fake.

const tempDirs: string[] = [];
const seq: string[] = [];

function makeHome(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-daemon-"));
  tempDirs.push(dir);
  ensureUserDirs(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [dir] }], ...config }));
  return dir;
}

class FakeDispatcher {
  approvals = {};
  onEvent?: unknown;
  constructor(_deps: unknown) {}
  async start() {
    seq.push("dispatcher.start");
    return [];
  }
  async stop() {
    seq.push("dispatcher.stop");
  }
  wake(): void {}
}

class FakeOrchestrator {
  /** The daemon wires `approval_resolved` here (chat-ops spec §6); fakes have no broker. */
  approvalBroker = { onResolved: undefined as unknown };
  constructor(_deps: unknown) {}
  async stop() {
    seq.push("orchestrator.stop");
  }
  /** The daemon subscribes for `approval_needed`; the fake never emits. */
  subscribe(_listener?: unknown): () => void {
    return () => {};
  }
}

/** Records every constructed runner (per `name`) without spawning anything. */
const runnerInstances: { name?: string; options: AgyAcpRunnerOptions }[] = [];

class RecordingRunner {
  readonly options: AgyAcpRunnerOptions;
  readonly name?: string;
  constructor(options: AgyAcpRunnerOptions) {
    this.options = options;
    this.name = options.name;
    runnerInstances.push({ name: options.name, options });
  }
  // The AgentRunner surface is never exercised here: the pipeline stops at the
  // worktree stage (the temp home is not a git repo).
  async startSession(): Promise<never> {
    throw new Error("RecordingRunner: no sessions in daemon tests");
  }
  async loadSession(): Promise<never> {
    throw new Error("RecordingRunner: no sessions in daemon tests");
  }
  async sendPrompt(): Promise<never> {
    throw new Error("RecordingRunner: no prompts in daemon tests");
  }
  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async close(): Promise<void> {}
}

/** Last HubOrchestrator deps captured by CapturingOrchestrator. */
let capturedOrchestratorDeps: Record<string, unknown> | null = null;

class CapturingOrchestrator {
  /** The daemon wires `approval_resolved` here (chat-ops spec §6); fakes have no broker. */
  approvalBroker = { onResolved: undefined as unknown };
  constructor(deps: Record<string, unknown>) {
    capturedOrchestratorDeps = deps;
    // The hub runner is created lazily by the real orchestrator; emulate that
    // so the hub runner's constructor options are recorded too.
    void (deps.runnerFactory as () => unknown)();
  }
  async stop() {
    seq.push("orchestrator.stop");
  }
  /** The daemon subscribes for `approval_needed`; the fake never emits. */
  subscribe(_listener?: unknown): () => void {
    return () => {};
  }
}

/** Fake dispatcher that triggers the daemon's pipeline closure once on start(). */
class PipelineTriggeringDispatcher {
  approvals = {};
  onEvent?: unknown;
  onError?: unknown;
  constructor(private readonly deps: Record<string, unknown>) {}
  async start(): Promise<unknown[]> {
    seq.push("dispatcher.start");
    const db = this.deps.db as Parameters<typeof createTask>[0];
    const task = createTask(db, { title: "Trigger runner env", body: "", projectSlug: "demo", workflow: "single-pass" });
    // The real pipeline never throws for expected failures; the temp home is
    // not a git repo, so the run fails cleanly after constructing the runners.
    await (this.deps.pipeline as (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<unknown>)(
      task,
      { signal: new AbortController().signal },
    );
    seq.push("pipeline.done");
    return [];
  }
  async stop() {
    seq.push("dispatcher.stop");
  }
  wake(): void {}
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runDaemon startup failure teardown", () => {
  test("ws bind failure stops the already-started dispatcher and closes the hub", async () => {
    seq.length = 0;
    const home = makeHome({ wsPort: 47399 });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => {
          seq.push("ws.start");
          throw new Error("EADDRINUSE");
        },
      },
    });
    await expect(promise).rejects.toThrow(/cannot bind ws server on 127\.0\.0\.1:47399.*EADDRINUSE/);
    expect(seq).toEqual(["dispatcher.start", "ws.start", "dispatcher.stop", "orchestrator.stop"]);
    expect(log.some((line) => line.includes("daemon ready"))).toBe(false);
  });

  test("unexpected cron scheduler failure tears down ws server, dispatcher and hub in order", async () => {
    seq.length = 0;
    const home = makeHome({
      wsPort: 47398,
      cronJobs: [{ id: "job", intervalSec: 60, prompt: "ping" }],
    });
    let closeCalls = 0;
    class BrokenCronScheduler {
      constructor() {
        throw new Error("boom");
      }
    }
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: () => {},
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: BrokenCronScheduler as unknown as typeof CronScheduler,
        startWsServer: async () => ({
          port: 47398,
          url: "http://127.0.0.1:47398",
          close: async () => {
            closeCalls += 1;
            seq.push("ws.close");
          },
        }),
      },
    });
    await expect(promise).rejects.toThrow("boom");
    expect(closeCalls).toBe(1);
    expect(seq).toEqual(["dispatcher.start", "ws.close", "dispatcher.stop", "orchestrator.stop"]);
  });

  test("makeHome creates the hub layout init relies on", () => {
    const home = makeHome({});
    expect(() => mkdirSync(join(home, "workflows"), { recursive: true })).not.toThrow();
  });

  test("a dispatcher.start() failure stops the dispatcher and closes the database", async () => {
    seq.length = 0;
    const home = makeHome({});
    let closed = 0;
    class FailingDispatcher extends FakeDispatcher {
      override async start(): Promise<never> {
        seq.push("dispatcher.start");
        throw new Error("recovery exploded");
      }
    }
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: () => {},
        KanbanDispatcher: FailingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        openDatabase: (path, options) => {
          const db = openDatabase(path, options);
          const originalClose = db.close.bind(db);
          return new Proxy(db, {
            get(target, prop, receiver) {
              if (prop === "close") {
                return () => {
                                  closed += 1;
                                  originalClose();
                                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      },
    });
    await expect(promise).rejects.toThrow("recovery exploded");
    expect(seq).toEqual(["dispatcher.start", "dispatcher.stop"]);
    expect(closed).toBe(1);
  });

  test("an empty projects list fails fast before anything starts (Task 8 handoff #3)", async () => {
    seq.length = 0;
    const home = makeHome({ projects: [] });
    let opened = 0;
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: () => {},
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        openDatabase: (path, options) => {
          opened += 1;
          return openDatabase(path, options);
        },
      },
    });
    await expect(promise).rejects.toThrow(
      /at least one project is required — run "herald project add <slug> --path <dir>"/,
    );
    expect(seq).toEqual([]);
    expect(opened).toBe(0);
  });
});

describe("runDaemon log hygiene", () => {
  test("a Telegram start failure quoting the bot token is logged redacted; SIGTERM still tears everything down", async () => {
    seq.length = 0;
    const TOKEN = "123456789:FAKE_TOKEN_FOR_TESTS_ONLY";
    const home = makeHome({ wsPort: 47397 });
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    const log: string[] = [];
    class FailingTelegram {
      constructor(_deps: unknown) {}
      async start(): Promise<never> {
        // Third-party error text that echoes the request URL / token verbatim.
        throw new Error(`getMe failed for bot${TOKEN}: 401 Unauthorized`);
      }
      async stop(): Promise<void> {
        seq.push("telegram.stop");
      }
    }
    class FakeBot {
      constructor(_token: string) {}
    }
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: FailingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({
          port: 47397,
          url: "http://127.0.0.1:47397",
          close: async () => {
            seq.push("ws.close");
          },
        }),
      },
    });
    const deadline = Date.now() + 5000;
    while (!log.some((line) => line.includes("daemon ready")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const failureLine = log.find((line) => line.includes("telegram failed to start"));
    expect(failureLine).toBeDefined();
    expect(failureLine).toContain("getMe failed for bot[REDACTED]: 401 Unauthorized");
    expect(log.join("\n")).not.toContain(TOKEN);
    expect(log.at(-1)).toContain("telegram=off");

    process.emit("SIGTERM", "SIGTERM");
    await promise;
    expect(seq).toEqual(["dispatcher.start", "ws.close", "dispatcher.stop", "orchestrator.stop"]);
  });
});

// ---------------------------------------------------------------------------
// Runner env markers + skills providers (Task 14 part A, spec §6.3, §8)
// ---------------------------------------------------------------------------

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("pollUntil: condition not met in time");
}

describe("persona and memory wiring (chat-ops spec §7)", () => {
  test("runDaemon hands the hub orchestrator a loadMemoryFiles provider that reads the home, plus the log", async () => {
    seq.length = 0;
    runnerInstances.length = 0;
    capturedOrchestratorDeps = null;
    const home = makeHome({ wsPort: 47396 });
    writeFileSync(join(home, "soul.md"), "You are a calm assistant.\n");
    writeFileSync(join(home, "user.md"), "<!-- profile -->\n- Prefers short answers\n");
    writeFileSync(join(home, "memory.md"), `- ${"x".repeat(2600)}\n`); // over 2500: a warning must reach the log
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: RecordingRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: PipelineTriggeringDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({
          port: 47396,
          url: "http://127.0.0.1:47396",
          close: async () => {
            seq.push("ws.close");
          },
        }),
      },
    });
    await pollUntil(() => seq.includes("pipeline.done"));
    await pollUntil(() => log.some((line) => line.includes("daemon ready")));
    process.emit("SIGTERM", "SIGTERM");
    await promise;

    const deps = capturedOrchestratorDeps as unknown as { loadMemoryFiles?: () => MemoryFiles; log?: unknown };
    expect(typeof deps.loadMemoryFiles).toBe("function");
    expect(typeof deps.log).toBe("function");
    const memory = deps.loadMemoryFiles!();
    expect(memory.persona).toBe("You are a calm assistant.");
    expect(memory.user).toBe("- Prefers short answers");
    expect(memory.memory).toBe(`- ${"x".repeat(2498)}`);
    expect(memory.files.map((status) => status.kind)).toEqual(["soul", "user", "memory"]);
    expect(memory.warnings).toHaveLength(1);
    expect(memory.warnings[0]).toContain("memory.md is 2602 chars after comments, over its limit of 2500 (memory.memoryMaxChars)");
  });

  test("runDaemon hands the hub orchestrator a search provider over the daemon's database (chat-ops spec §8)", async () => {
    seq.length = 0;
    runnerInstances.length = 0;
    capturedOrchestratorDeps = null;
    const home = makeHome({ wsPort: 47397 });
    // Facts (memory-facts II spec §4.3): read from the home's memory files on each facts search.
    writeFileSync(join(home, "memory.md"), "<!-- notes -->\nТесты: bun test\n");
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({
          port: 47397,
          url: "http://127.0.0.1:47397",
          close: async () => {
            seq.push("ws.close");
          },
        }),
      },
    });

    try {
      expect(capturedOrchestratorDeps).not.toBeNull();
      // Teardown below emits SIGTERM: wait until the daemon registered its handler.
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      // A second connection, as `herald send` would open one: the FTS5 triggers
      // index the row for the daemon's connection too (WAL).
      const db = openDatabase(join(home, "hub.db"));
      try {
        appendMessage(db, { role: "assistant", source: "cli", content: "The judge was geo-blocked this morning" }, 1_000);
        createTask(db, { title: "Проверка крона", body: "", projectSlug: "demo", workflow: "single-pass" }, 2_000);
      } finally {
        db.close();
      }
      const deps = capturedOrchestratorDeps as unknown as {
        search?: (query: string, options?: { limit?: number; kinds?: "facts"[] }) => Array<Record<string, unknown>>;
      };
      expect(typeof deps.search).toBe("function");
      const hits = deps.search!("geo-bloc", { limit: 8 })!;
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ kind: "messages", role: "assistant", source: "cli", taskId: null });
      expect(Number(hits[0]!.createdAt)).toBe(1_000);
      expect(String(hits[0]!.excerpt)).toMatch(/«geo-blocked»/);
      expect(deps.search!("крона")!).toHaveLength(1);
      expect(deps.search!("nothing-here")!).toEqual([]);
      // `/search facts <query>`: the facts kind scans the home's memory files, read afresh per search.
      expect(deps.search!("bun", { kinds: ["facts"] })).toEqual([{ kind: "facts", id: "memory#1", title: "memory.md", excerpt: "Тесты: «bun» test" }]);
      writeFileSync(join(home, "memory.md"), "<!-- notes -->\nТесты: bun test\nherald search scans memory files\n");
      expect(deps.search!("scans", { limit: 8, kinds: ["facts"] })).toEqual([{ kind: "facts", id: "memory#2", title: "memory.md", excerpt: "herald search «scans» memory files" }]);
      expect(deps.search!("scans", { limit: 8 })).toEqual([]); // the default kinds never read the files
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);
});

describe("runner env role markers", () => {
  test("worker and judge runners carry role markers, the hub runner none — even with an inherited HERALD_ROLE", async () => {
    seq.length = 0;
    runnerInstances.length = 0;
    capturedOrchestratorDeps = null;
    const home = makeHome({ wsPort: 47395 });
    const savedRole = process.env.HERALD_ROLE;
    const log: string[] = [];
    process.env.HERALD_ROLE = "worker"; // inherited: must be stripped from the hub runner
    try {
      const promise = runDaemon({
        homeDir: home,
        deps: {
          log: (message) => log.push(message),
          AgyAcpRunner: RecordingRunner as unknown as typeof AgyAcpRunner,
          KanbanDispatcher: PipelineTriggeringDispatcher as unknown as typeof KanbanDispatcher,
          HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
          startWsServer: async () => ({
            port: 47395,
            url: "http://127.0.0.1:47395",
            close: async () => {
              seq.push("ws.close");
            },
          }),
        },
      });

      // The pipeline closure constructs one worker + one judge runner, then
      // fails cleanly at the worktree stage. Signal teardown only after the
      // daemon is fully started (its SIGTERM handler registers last).
      await pollUntil(() => seq.includes("pipeline.done"));
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      process.emit("SIGTERM", "SIGTERM");
      await promise;

      const hub = runnerInstances.find((r) => r.name === "hub");
      const worker = runnerInstances.find((r) => r.name === "worker");
      const judge = runnerInstances.find((r) => r.name === "judge");
      expect(hub).toBeDefined();
      expect(worker).toBeDefined();
      expect(judge).toBeDefined();

      expect(worker!.options.env?.HERALD_ROLE).toBe("worker");
      expect(worker!.options.env?.HERALD_PROJECT).toBe("demo");
      expect(judge!.options.env?.HERALD_ROLE).toBe("judge");
      expect(judge!.options.env?.HERALD_PROJECT).toBeUndefined();
      // The hub runner carries neither marker; the inherited role is removed.
      expect(hub!.options.env?.HERALD_ROLE).toBeUndefined();
      expect(hub!.options.env?.HERALD_PROJECT).toBeUndefined();

      expect(seq).toEqual(["dispatcher.start", "pipeline.done", "ws.close", "dispatcher.stop", "orchestrator.stop"]);
    } finally {
      if (savedRole === undefined) delete process.env.HERALD_ROLE;
      else process.env.HERALD_ROLE = savedRole;
    }
  }, 15_000);

  test("the hub orchestrator receives a skillsIndex provider rendering the profile tier", async () => {
    seq.length = 0;
    runnerInstances.length = 0;
    capturedOrchestratorDeps = null;
    const home = makeHome({ wsPort: 47394 });
    const skillDir = join(home, "skills", "deploy-checklist");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: deploy-checklist", "description: Use when shipping a release to production.", "---", "", "Step one.", ""].join("\n"),
    );
    const log: string[] = [];

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({
          port: 47394,
          url: "http://127.0.0.1:47394",
          close: async () => {
            seq.push("ws.close");
          },
        }),
      },
    });

    try {
      // The orchestrator (and its deps) are constructed synchronously, but
      // signal teardown only after the daemon registered its SIGTERM handler.
      expect(capturedOrchestratorDeps).not.toBeNull();
      const skillsIndex = capturedOrchestratorDeps!.skillsIndex as () => string;
      expect(typeof skillsIndex).toBe("function");
      const rendered = skillsIndex();
      expect(rendered).toContain("Skills (procedures this hub has learned");
      expect(rendered).toContain("- deploy-checklist — Use when shipping a release to production.");
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("runDaemon wires meta.getSkillsCount gated on config.skills.enabled and excluding disabled skills", async () => {
    const writeSkill = (home: string, name: string): void => {
      const dir = join(home, "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        ["---", `name: ${name}`, "description: Use when running this test skill workflow.", "---", "", "Do the thing.", ""].join("\n"),
      );
    };

    // Case 1: skills enabled — counts only active valid skills (excludes disabled & invalid)
    const enabledHome = makeHome({
      wsPort: 47406,
      skills: { enabled: true, disabled: ["disabled-skill"] },
    });
    writeSkill(enabledHome, "active-one");
    writeSkill(enabledHome, "active-two");
    writeSkill(enabledHome, "disabled-skill");
    const brokenDir = join(enabledHome, "skills", "broken-skill");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "SKILL.md"), "no frontmatter here\n");

    let enabledMeta: WsServerMeta | undefined;
    const enabledLog: string[] = [];
    const enabledPromise = runDaemon({
      homeDir: enabledHome,
      deps: {
        log: (message) => enabledLog.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async (opts) => {
          enabledMeta = opts.meta;
          return { port: 47406, url: "http://127.0.0.1:47406", close: async () => {} };
        },
      },
    });
    try {
      await pollUntil(() => enabledLog.some((line) => line.includes("daemon ready")));
      expect(typeof enabledMeta?.getSkillsCount).toBe("function");
      expect(enabledMeta!.getSkillsCount!()).toBe(2);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await enabledPromise;
    }

    // Case 2: skills disabled — always returns 0 even when valid skills exist
    const disabledHome = makeHome({
      wsPort: 47407,
      skills: { enabled: false },
    });
    writeSkill(disabledHome, "active-one");

    let disabledMeta: WsServerMeta | undefined;
    const disabledLog: string[] = [];
    const disabledPromise = runDaemon({
      homeDir: disabledHome,
      deps: {
        log: (message) => disabledLog.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async (opts) => {
          disabledMeta = opts.meta;
          return { port: 47407, url: "http://127.0.0.1:47407", close: async () => {} };
        },
      },
    });
    try {
      await pollUntil(() => disabledLog.some((line) => line.includes("daemon ready")));
      expect(typeof disabledMeta?.getSkillsCount).toBe("function");
      expect(disabledMeta!.getSkillsCount!()).toBe(0);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await disabledPromise;
    }
  }, 15_000);
});

describe("cron hot reload (Task 21, chat-ops spec §5.2)", () => {
  /** Real scheduler, plus a record of every construction / updateJobs call. */
  class RecordingCronScheduler extends CronScheduler {
    static instances: RecordingCronScheduler[] = [];
    updates: CronSchedulerDeps["jobs"][] = [];
    constructor(deps: CronSchedulerDeps) {
      super(deps);
      RecordingCronScheduler.instances.push(this);
    }
    updateJobs(jobs: CronSchedulerDeps["jobs"]): ReturnType<CronScheduler["updateJobs"]> {
      this.updates.push(jobs);
      return super.updateJobs(jobs);
    }
  }

  test("a hub that started with zero jobs gets a scheduler on the first reload; /loop's control and the ws reload share it", async () => {
    seq.length = 0;
    RecordingCronScheduler.instances = [];
    capturedOrchestratorDeps = null;
    let wsOptions: Record<string, unknown> | null = null;
    const home = makeHome({ wsPort: 47396, cronJobs: [] });
    const log: string[] = [];

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: RecordingCronScheduler as unknown as typeof CronScheduler,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as Record<string, unknown>;
          return {
            port: 47396,
            url: "http://127.0.0.1:47396",
            close: async () => {
              seq.push("ws.close");
            },
          };
        },
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      // Zero jobs at startup -> no scheduler yet.
      expect(RecordingCronScheduler.instances).toHaveLength(0);
      expect(log.some((line) => line.includes("cron=0 jobs"))).toBe(true);

      const reloadCron = wsOptions!.reloadCron as () => CronReloadResult;
      const cron = capturedOrchestratorDeps!.cron as CronControl;
      expect(typeof reloadCron).toBe("function");
      expect(typeof cron.add).toBe("function");

      // `herald cron add` while the daemon runs: the CLI rewrote config.json …
      mutateConfig(home, (root) => {
        root.cronJobs = [{ id: "late", intervalSec: 3600, prompt: "added while running" }];
      });
      // … and asked for a reload: the first job creates + starts the scheduler, no restart.
      expect(reloadCron()).toEqual({ ok: true, count: 1, added: ["late"], removed: [], updated: [] });
      const scheduler = RecordingCronScheduler.instances[0]!;
      expect(scheduler.running).toBe(true);
      expect(scheduler.listJobs().map((entry) => entry.job.id)).toEqual(["late"]);

      // /loop goes through the same path: config rewrite + scheduler.updateJobs.
      const added = cron.add({ id: "loop-check-1", interval: "10m", prompt: "check" });
      expect(added.ok).toBe(true);
      expect(added.ok && added.reload).toMatchObject({ ok: true, count: 2 });
      expect(scheduler.listJobs().map((entry) => entry.job.id)).toEqual(["late", "loop-check-1"]);
      expect(loadConfig(home).config.cronJobs.map((job) => job.id)).toEqual(["late", "loop-check-1"]);
      expect(cron.list().map((entry) => entry.job.id)).toEqual(["late", "loop-check-1"]);
      expect(scheduler.updates).toHaveLength(1);

      // A hand edit that breaks the job list is reported, and the live schedule is untouched.
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [home] }], cronJobs: [{ id: "broken" }] }),
      );
      const rejected = reloadCron();
      expect(rejected.ok).toBe(false);
      expect(rejected.ok === false && rejected.error).toContain("Invalid cron configuration");
      expect(scheduler.listJobs().map((entry) => entry.job.id)).toEqual(["late", "loop-check-1"]);
      // Invalid JSON on disk -> the loadConfig error, still no crash.
      writeFileSync(join(home, "config.json"), "{nope");
      const corrupt = reloadCron();
      expect(corrupt.ok).toBe(false);
      expect(corrupt.ok === false && corrupt.error).toContain("Invalid JSON");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    // Teardown stopped the lazily created scheduler too.
    expect(RecordingCronScheduler.instances[0]!.running).toBe(false);
    expect(seq).toContain("orchestrator.stop");
  }, 15_000);

  test("a reload landing between the ws bind and the cron step never yields a second scheduler", async () => {
    seq.length = 0;
    RecordingCronScheduler.instances = [];
    // A startup config that already has a job: step k would normally create
    // the scheduler itself. A request that arrives right after the bind
    // (e.g. while Telegram starts) must be the ONLY creation.
    const home = makeHome({ wsPort: 47397, cronJobs: [{ id: "early", intervalSec: 3600, prompt: "x" }] });
    const log: string[] = [];
    const captured: { reload: CronReloadResult | null } = { reload: null };

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: RecordingCronScheduler as unknown as typeof CronScheduler,
        startWsServer: async (opts) => {
          // Simulate `POST /api/cron/reload` arriving before step k runs.
          captured.reload = (opts as unknown as { reloadCron: () => CronReloadResult }).reloadCron();
          return { port: 47397, url: "http://127.0.0.1:47397", close: async () => {} };
        },
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(captured.reload).toEqual({ ok: true, count: 1, added: ["early"], removed: [], updated: [] });
      expect(RecordingCronScheduler.instances).toHaveLength(1);
      expect(RecordingCronScheduler.instances[0]!.running).toBe(true);
      expect(RecordingCronScheduler.instances[0]!.listJobs().map((entry) => entry.job.id)).toEqual(["early"]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    expect(RecordingCronScheduler.instances).toHaveLength(1);
    expect(RecordingCronScheduler.instances[0]!.running).toBe(false);
  }, 15_000);
});

describe("cron skills append", () => {
  test("buildCronSystemPromptAppend: bare default without skills, index appended with skills", () => {
    const emptyHome = makeHome({}); // ensureUserDirs created an empty skills/ dir
    const config = appConfigSchema.parse({ profile: "test", projects: [{ slug: "demo", paths: [emptyHome] }] });
    expect(buildCronSystemPromptAppend(config, emptyHome)).toBe(DEFAULT_CRON_SYSTEM_PROMPT_APPEND);

    const skillHome = makeHome({});
    const skillDir = join(skillHome, "skills", "retry-after-timeout");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: retry-after-timeout", "description: Use when a run times out and a retry makes sense.", "---", "", "Back off, then retry once.", ""].join("\n"),
    );
    const append = buildCronSystemPromptAppend(config, skillHome);
    expect(append.startsWith(DEFAULT_CRON_SYSTEM_PROMPT_APPEND + "\n\n")).toBe(true);
    expect(append).toContain("Skills (procedures this hub has learned");
    expect(append).toContain("- retry-after-timeout — Use when a run times out and a retry makes sense.");
  });

  test("buildCronSystemPromptAppend: user.md + memory.md (never soul.md) follow the skills index; truncation warnings reach the log", () => {
    const home = makeHome({});
    const config = appConfigSchema.parse({ profile: "test", projects: [{ slug: "demo", paths: [home] }] });
    writeFileSync(join(home, "soul.md"), "PERSONA TEXT\n");
    writeFileSync(join(home, "user.md"), "<!-- profile -->\n- Prefers short summaries\n");
    // 2602 chars after comments against the 2500 default: cut at the limit.
    writeFileSync(join(home, "memory.md"), `- ${"x".repeat(2600)}\n`);
    // A profile skill: the index comes first, the memory appendix last.
    const skillDir = join(home, "skills", "deploy-checklist");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: deploy-checklist", "description: Use when shipping a release to production.", "---", "", "Step one.", ""].join("\n"),
    );
    const logged: string[] = [];
    const append = buildCronSystemPromptAppend(config, home, (message) => logged.push(message));
    expect(append.startsWith(`${DEFAULT_CRON_SYSTEM_PROMPT_APPEND}\n\n`)).toBe(true);
    const index = append.indexOf("- deploy-checklist — Use when shipping a release to production.");
    const user = append.indexOf("About the user:\n- Prefers short summaries");
    expect(index).toBeGreaterThan(0);
    expect(user).toBeGreaterThan(index);
    expect(append).toContain(`\n\nAbout the user:\n- Prefers short summaries\n\nHub memory:\n- ${"x".repeat(2498)}`);
    expect(append.endsWith("x".repeat(2498))).toBe(true);
    expect(append).not.toContain("PERSONA");
    expect(append).not.toContain("x".repeat(2499));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^memory file truncated: memory\.md is 2602 chars after comments, over its limit of 2500 \(memory\.memoryMaxChars\)/);

    // A fact added after the first render is in the next one (read per session), no restart.
    writeFileSync(join(home, "user.md"), `<!-- profile -->\n- Prefers short summaries\n- Works in Europe/Berlin\n`);
    const second = buildCronSystemPromptAppend(config, home);
    expect(second).toContain("- Works in Europe/Berlin");
  });

  test("buildCronSchedulerDeps with homeDir wires a per-session provider (fresh index, bare default without)", () => {
    const skillHome = makeHome({});
    const skillDir = join(skillHome, "skills", "deploy-checklist");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: deploy-checklist", "description: Use when shipping a release to production.", "---", "", "Step one.", ""].join("\n"),
    );
    const config = appConfigSchema.parse({ profile: "test", projects: [{ slug: "demo", paths: [skillHome] }] });
    const db = openDatabase(":memory:");
    const deps = buildCronSchedulerDeps({
      config,
      db,
      secrets: [],
      runnerFactory: () => {
        throw new Error("not used");
      },
      chat: { postSystemMessage: () => {} },
      cwd: skillHome,
      homeDir: skillHome,
    });
    expect(typeof deps.systemPromptAppend).toBe("function");
    expect((deps.systemPromptAppend as () => string)()).toContain("- deploy-checklist — Use when shipping a release to production.");

    // Without homeDir the dep stays unset (scheduler uses its byte-stable default).
    const plain = buildCronSchedulerDeps({
      config,
      db,
      secrets: [],
      runnerFactory: () => {
        throw new Error("not used");
      },
      chat: { postSystemMessage: () => {} },
      cwd: skillHome,
    });
    expect(plain.systemPromptAppend).toBeUndefined();
    db.close();
  });

  test("buildCronSchedulerDeps passes homeDir and config through, so a prompt job with `project` gets the facts appendix (memory-facts II spec §4.2)", async () => {
    const home = makeHome({});
    mkdirSync(join(home, "projects", "demo"), { recursive: true });
    writeFileSync(join(home, "projects", "demo", "memory.md"), "<!-- facts -->\n- Deploys go through scripts/deploy.sh\n");
    const config = appConfigSchema.parse({
      profile: "test",
      projects: [{ slug: "demo", paths: [home] }],
      cronJobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
    });
    const db = openDatabase(":memory:");
    const appendages: Array<string | undefined> = [];
    const runnerFactory = (): AgentRunner => ({
      startSession: async (opts) => {
        appendages.push(opts.systemPromptAppend);
        return { sessionId: "s1", agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: true };
      },
      loadSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async (sessionId) => ({ sessionId, stopReason: "end_turn", text: "ok", cancelled: false }),
      cancel: async () => {},
      closeSession: async () => {},
      close: async () => {},
    });
    const base = {
      config,
      db,
      secrets: [],
      runnerFactory,
      chat: { postSystemMessage: () => {} },
      cwd: home,
    };

    const withHome = buildCronSchedulerDeps({ ...base, homeDir: home });
    expect(withHome.homeDir).toBe(home);
    expect(withHome.config).toBe(config);
    const scheduler = new CronScheduler(withHome);
    await scheduler.tickJob("brief");
    scheduler.stop();
    expect(appendages).toHaveLength(1);
    expect(appendages[0]).toBe(`${buildCronSystemPromptAppend(config, home)}\n\nProject facts (demo) — what is true about this repository in every task:\n- Deploys go through scripts/deploy.sh`);

    // Without homeDir the dep stays unset (no facts without a home); config is still passed.
    const plain = buildCronSchedulerDeps(base);
    expect(plain.homeDir).toBeUndefined();
    expect(plain.config).toBe(config);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Reflector hook (Task 16, spec §7.4 / §15): the daemon reacts to
// task_finished fire-and-forget with a dedicated read-only runner.
// ---------------------------------------------------------------------------

/** Fake dispatcher that completes a task and emits task_finished through the daemon's listener. */
class ReflectingDispatcher {
  approvals = {};
  onEvent?: unknown;
  onError?: unknown;
  static last: ReflectingDispatcher | null = null;
  constructor(readonly deps: Record<string, unknown>) {
    ReflectingDispatcher.last = this;
  }
  async start(): Promise<unknown[]> {
    seq.push("dispatcher.start");
    return [];
  }
  async stop(): Promise<void> {
    seq.push("dispatcher.stop");
  }
  wake(): void {}
  /** Creates + completes a task, then emits task_finished exactly like the real dispatcher does. */
  finish(outcome: Record<string, unknown>, status: "done" | "failed" = "done"): TaskRecord {
    const db = this.deps.db as Parameters<typeof createTask>[0];
    const task = createTask(db, { title: "Ship the retry helper", body: "Add it.", projectSlug: "demo", workflow: "gated" });
    const finished = status === "done" ? completeTask(db, task.id, "Worker text\nCommits:\nfeat: retry", 2000) : failTask(db, task.id, "push_failed", 2000);
    (this.onEvent as (event: unknown) => void)({ type: "task_finished", task: finished, outcome });
    return finished;
  }
}

/** A runner whose turn texts come from a per-name script; `"__hang__"` hangs until the turn's signal aborts. */
class ScriptedRunner {
  static scripts: Record<string, string[]> = {};
  static instances: ScriptedRunner[] = [];
  readonly options: AgyAcpRunnerOptions;
  readonly startCalls: StartSessionOptions[] = [];
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly closedSessions: string[] = [];
  closed = 0;

  constructor(options: AgyAcpRunnerOptions) {
    this.options = options;
    ScriptedRunner.instances.push(this);
  }
  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    return { sessionId: `s_${this.options.name}`, agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
  }
  async loadSession(): Promise<StartSessionResult> {
    throw new Error("ScriptedRunner: no loadSession");
  }
  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    const text = (ScriptedRunner.scripts[this.options.name ?? ""] ?? [])[this.prompts.length - 1];
    if (text === undefined) throw new Error(`ScriptedRunner[${this.options.name}]: no script for turn ${this.prompts.length}`);
    if (text === "__hang__") {
      return new Promise<AcpTurnResult>((resolve) => {
        const signal = opts?.signal;
        if (!signal || signal.aborted) {
          resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true });
          return;
        }
        signal.addEventListener("abort", () => resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true }), { once: true });
      });
    }
    return { sessionId, stopReason: "end_turn", text, cancelled: false };
  }
  async cancel(): Promise<void> {}
  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }
  async close(): Promise<void> {
    this.closed += 1;
  }
}

const T16_CANDIDATES = JSON.stringify({
  candidates: [{ scope: "profile", target: "NEW", workingTitle: "Retry a worker once after a timeout" }],
  reason: "the judge noted timeouts are transient",
});
const T16_LESSONS = JSON.stringify({
  lessons: [
    {
      scope: "profile",
      op: "create",
      name: "retry-after-timeout",
      description: "Use when a worker turn times out. Retry the task once.",
      rationale: "timeouts are transient",
      body: "Retry the task once after a worker timeout before treating it as a failure.",
    },
  ],
});

describe("reflector hook (Task 16)", () => {
  test("a finished task with judge notes starts a dedicated reflector runner fire-and-forget; lessons land as skill_learned + a system chat message", async () => {
    seq.length = 0;
    ScriptedRunner.scripts = { reflector: [T16_CANDIDATES, T16_LESSONS] };
    ScriptedRunner.instances = [];
    const home = makeHome({ wsPort: 47391 });
    const log: string[] = [];
    firedHooks = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: ReflectingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        createHookDispatcher: recordingHooks,
        startWsServer: async () => ({ port: 47391, url: "http://127.0.0.1:47391", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ReflectingDispatcher.last!;
      const judgeText = "Verdict: PASS\nNon-blocking notes: timeouts were transient here.";
      const task = dispatcher.finish({ kind: "done", summary: "Worker text", judgeText });
      const before = getTask(dispatcher.deps.db as Parameters<typeof createTask>[0], task.id)!;

      // The listener returned immediately: the reflector runner exists synchronously,
      // the lessons arrive later.
      const reflector = ScriptedRunner.instances.find((r) => r.options.name === "reflector");
      expect(reflector).toBeDefined();
      expect(reflector!.prompts.length).toBe(0);

      await pollUntil(() => listTaskEvents(dispatcher.deps.db as Parameters<typeof createTask>[0], task.id).some((e) => e.kind === "skill_learned"));

      // Dedicated read-only runner: role marker, reflector model, hub home cwd, no project marker.
      expect(reflector!.options.env?.HERALD_ROLE).toBe("reflector");
      expect(reflector!.options.env?.HERALD_PROJECT).toBeUndefined();
      expect(reflector!.options.model).toBeUndefined();
      expect(reflector!.options.cwd).toBe(home);
      expect(reflector!.startCalls).toHaveLength(1);
      expect(reflector!.startCalls[0]!.cwd).toBe(home);
      expect(reflector!.prompts).toHaveLength(2);
      expect(reflector!.prompts[0]!.prompt).toContain("Ship the retry helper");
      expect(reflector!.prompts[0]!.prompt).toContain("Non-blocking notes: timeouts were transient");
      expect(reflector!.prompts[1]!.prompt).toContain("Retry a worker once after a timeout");
      expect(reflector!.closedSessions).toHaveLength(1);

      // The lesson was applied through the pipeline and reported in chat.
      const skillMd = join(home, "skills", "retry-after-timeout", "SKILL.md");
      await pollUntil(() => existsSync(skillMd));
      expect(readFileSync(skillMd, "utf8")).toContain("Retry the task once after a worker timeout");
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      const learned = listTaskEvents(db, task.id).find((e) => e.kind === "skill_learned")!;
      expect((learned.payload.lessons as Array<{ op: string; skillId: string }>)[0]).toMatchObject({ op: "create", skillId: "profile/retry-after-timeout" });
      // The same settlement reaches the skill_learned lifecycle hook (chat-ops spec §6).
      await pollUntil(() => firedHooks.some((hook) => hook.event === "skill_learned"));
      const skillHook = firedHooks.find((hook) => hook.event === "skill_learned")!;
      expect(skillHook.payload).toMatchObject({
        taskId: task.id,
        lessons: [{ op: "create", skillId: "profile/retry-after-timeout" }],
        rejected: [],
      });
      expect(JSON.stringify(skillHook.payload)).not.toContain("Retry the task once after a worker timeout\n");
      // task_finished fired as well (before the reflection).
      expect(firedHooks.some((hook) => hook.event === "task_finished" && JSON.stringify(hook.payload).includes(task.id))).toBe(true);
      const notice = listMessagesSince(db, 0).find((m) => m.content.includes(`🎓 Skills updated after ${task.id}`));
      expect(notice).toBeDefined();
      expect(notice!.taskId).toBe(task.id);
      expect(notice!.role).toBe("system");
      expect(notice!.source).toBe("system");

      // The terminal task record is untouched except for the new event.
      const after = getTask(db, task.id)!;
      expect(after.status).toBe(before.status);
      expect(after.resultSummary).toBe(before.resultSummary);
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(after.completedAt).toBe(before.completedAt);
      expect(log.some((line) => line.includes(`reflection ${task.id}`))).toBe(true);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("autoLearn off starts no reflector for a finished task", async () => {
    seq.length = 0;
    ScriptedRunner.scripts = { reflector: [JSON.stringify({ candidates: [] })] };
    ScriptedRunner.instances = [];
    const home = makeHome({ wsPort: 47392, skills: { autoLearn: "off" } });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: ReflectingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({ port: 47392, url: "http://127.0.0.1:47392", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      ReflectingDispatcher.last!.finish({ kind: "done", judgeText: "Verdict: PASS" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ScriptedRunner.instances.some((r) => r.options.name === "reflector")).toBe(false);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("shutdown aborts a running reflection: the turn's signal fires, the session closes and the daemon stops promptly", async () => {
    seq.length = 0;
    ScriptedRunner.scripts = { reflector: ["__hang__"] };
    ScriptedRunner.instances = [];
    const home = makeHome({ wsPort: 47393, skills: { reflectOn: ["failed"] } });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: ReflectingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({ port: 47393, url: "http://127.0.0.1:47393", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ReflectingDispatcher.last!;
      // done is outside reflectOn here: no reflector.
      dispatcher.finish({ kind: "done", judgeText: "Verdict: PASS" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ScriptedRunner.instances.some((r) => r.options.name === "reflector")).toBe(false);
      // failed is inside: the reflection starts and hangs on turn 1.
      dispatcher.finish({ kind: "failed", reason: "push_failed" }, "failed");
      await pollUntil(() => ScriptedRunner.instances.some((r) => r.options.name === "reflector" && r.prompts.length === 1));
      const reflector = ScriptedRunner.instances.find((r) => r.options.name === "reflector")!;
      const signal = reflector.prompts[0]!.opts!.signal!;
      expect(signal.aborted).toBe(false);
    } finally {
      const started = Date.now();
      process.emit("SIGTERM", "SIGTERM");
      await promise;
      expect(Date.now() - started).toBeLessThan(5_000);
    }
    const reflector = ScriptedRunner.instances.find((r) => r.options.name === "reflector")!;
    await pollUntil(() => reflector.prompts[0]!.opts!.signal!.aborted && reflector.closedSessions.length === 1 && reflector.closed === 1);
    expect(seq).toContain("dispatcher.stop");
  }, 15_000);

  test("reflection auto-consolidates a full project facts file through the curator runner and saves the fact", async () => {
    seq.length = 0;
    ScriptedRunner.scripts = {
      reflector: [JSON.stringify({ candidates: [], facts: ["Run bun test before merge."], reason: "fact" })],
      curator: ["<<<MEMORY\n- Compacted existing project conventions.\nMEMORY>>>\n"],
    };
    ScriptedRunner.instances = [];
    const home = makeHome({ wsPort: 47394, memory: { projectMaxChars: 95, autoConsolidate: true } });
    const projMemPath = join(home, "projects", "demo", "memory.md");
    mkdirSync(join(home, "projects", "demo"), { recursive: true });
    writeFileSync(
      projMemPath,
      "<!-- demo -->\n- Verbose existing project convention number one filling the budget.\n- Another existing line.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: ReflectingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({ port: 47394, url: "http://127.0.0.1:47394", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ReflectingDispatcher.last!;
      const task = dispatcher.finish({ kind: "done", judgeText: "Verdict: PASS" });
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      await pollUntil(() => listTaskEvents(db, task.id).some((e) => e.kind === "fact_learned"));
      const curator = ScriptedRunner.instances.find((r) => r.options.name === "curator");
      expect(curator).toBeDefined();
      expect(curator!.options.env?.HERALD_ROLE).toBe("curator");
      expect(curator!.options.permissionPolicy).toBe("deny_all");
      expect(curator!.closed).toBe(1);
      const savedText = readFileSync(projMemPath, "utf8");
      expect(savedText).toContain("- Compacted existing project conventions.");
      expect(savedText).toContain("- Run bun test before merge.");
      expect(log.some((line) => line.includes("auto-consolidated:"))).toBe(true);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// Curator scheduler (Task 17, spec §9): started after the dispatcher, stopped
// before it, with a dedicated read-only curator runner per sweep.
// ---------------------------------------------------------------------------

let capturedCuratorDeps: CuratorSchedulerDeps | null = null;

class TracingCuratorScheduler extends CuratorScheduler {
  static last: TracingCuratorScheduler | null = null;
  constructor(deps: CuratorSchedulerDeps) {
    super(deps);
    capturedCuratorDeps = deps;
    TracingCuratorScheduler.last = this;
  }
  start(): void {
    seq.push("curator.start");
    super.start();
  }
  async stop(): Promise<void> {
    seq.push("curator.stop");
    await super.stop();
  }
}

/** ReflectingDispatcher + the idle surface the scheduler's gate reads. */
class IdleDispatcher extends ReflectingDispatcher {
  approvals = { hasPending: () => false };
  get inProgress(): number {
    return 0;
  }
}

/** CapturingOrchestrator + a postSystemMessage that really writes the chat. */
class PostingOrchestrator extends CapturingOrchestrator {
  constructor(deps: Record<string, unknown>) {
    super(deps);
    (this as unknown as { deps: Record<string, unknown> }).deps = deps;
  }
  postSystemMessage(text: string): void {
    const deps = (this as unknown as { deps: Record<string, unknown> }).deps;
    appendMessage(deps.db as Parameters<typeof appendMessage>[0], { taskId: null, role: "assistant", source: "system", content: text });
  }
}

describe("curator scheduler (Task 17)", () => {
  test("started after the dispatcher with a dedicated curator runner; a sweep is logged + posted to the chat; stopped before the dispatcher", async () => {
    seq.length = 0;
    ScriptedRunner.instances = [];
    capturedCuratorDeps = null;
    const home = makeHome({ wsPort: 47394 });
    // An old agent-created skill: the sweep archives it.
    const skillDir = join(home, "skills", "old-lesson");
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: old-lesson\ndescription: Use when the old lesson applies.\n---\n\nStep one.\n", { mode: 0o600 });
    recordUsage(home, { id: "profile/old-lesson", type: "create", by: "agent", ts: Math.floor(Date.now() / 1000) - 200 * 86_400 });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: IdleDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: PostingOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47394, url: "http://127.0.0.1:47394", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(seq.indexOf("curator.start")).toBeGreaterThan(seq.indexOf("dispatcher.start"));

      // Dedicated read-only runner: curator role marker, curator model, hub home cwd, no project marker.
      const deps = capturedCuratorDeps!;
      const runner = deps.runnerFactory!() as unknown as ScriptedRunner;
      expect(runner.options).toMatchObject({ name: "curator", cwd: home });
      expect(runner.options.model).toBeUndefined();
      expect(runner.options.env?.HERALD_ROLE).toBe("curator");
      expect(runner.options.env?.HERALD_PROJECT).toBeUndefined();
      // The idle gate reads the dispatcher's in-flight / pending-approval surface.
      expect(deps.isIdle!()).toBe(true);

      // A sweep through the daemon's wiring: deterministic part only (one skill
      // is below consolidateMinSkills, so no curator session is opened).
      const scheduler = TracingCuratorScheduler.last;
      expect(scheduler).not.toBeNull();
      const result = await scheduler!.runNow();
      expect(result!.archived.map((skill) => skill.skillId)).toEqual(["profile/old-lesson"]);
      expect(existsSync(join(home, "skills", ".archive", "profile--old-lesson"))).toBe(true);
      expect(log).toContain("🧹 Curator: 1 stale, 1 archived, consolidation skipped");
      const db = ReflectingDispatcher.last!.deps.db as Parameters<typeof appendMessage>[0];
      const posted = listMessagesSince(db, 0).find((message) => message.content.startsWith("🧹 Curator:"));
      expect(posted).toMatchObject({ taskId: null, role: "assistant", source: "system" });
      // No curator session was opened (one skill is below consolidateMinSkills).
      const curatorRunner = ScriptedRunner.instances.find((r) => r.options.name === "curator")!;
      expect(curatorRunner.startCalls).toHaveLength(0);
      expect(curatorRunner.prompts).toHaveLength(0);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    expect(seq.indexOf("curator.stop")).toBeGreaterThan(-1);
    expect(seq.indexOf("curator.stop")).toBeLessThan(seq.indexOf("dispatcher.stop"));
  }, 15_000);

  test("curator disabled in config -> no scheduler is created", async () => {
    seq.length = 0;
    capturedCuratorDeps = null;
    const home = makeHome({ wsPort: 47395, skills: { curator: { enabled: false } } });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: IdleDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: PostingOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47395, url: "http://127.0.0.1:47395", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(capturedCuratorDeps).toBeNull();
      expect(seq).not.toContain("curator.start");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    expect(seq).not.toContain("curator.stop");
  }, 15_000);
});

// ---------------------------------------------------------------------------
// Lifecycle event hooks (Task 22, chat-ops spec §6)
// ---------------------------------------------------------------------------

interface FiredHook {
  event: string;
  payload: unknown;
}

let firedHooks: FiredHook[] = [];
let capturedHookOptions: Record<string, unknown> | null = null;
let hookAbortCalls = 0;

/** Stands in for `createHookDispatcher`: records every `fire` and the options; mirrors the real drain-on-abort contract. */
class RecordingHookDispatcher {
  inFlight = 0;
  drained = false;
  constructor(options: Record<string, unknown>) {
    capturedHookOptions = options;
  }
  fire(event: string, payload: unknown): void {
    if (this.drained) return;
    firedHooks.push({ event, payload: JSON.parse(JSON.stringify(payload)) });
  }
  abort(): void {
    hookAbortCalls += 1;
    this.drained = true;
  }
  async idle(): Promise<void> {}
}

const recordingHooks = ((options: Record<string, unknown>) => new RecordingHookDispatcher(options)) as unknown as typeof createHookDispatcher;

/** Emits the dispatcher lifecycle events exactly like the real dispatcher, from start(). */
class EmittingDispatcher {
  approvals: Record<string, unknown> = {};
  onEvent?: unknown;
  onError?: unknown;
  static last: EmittingDispatcher | null = null;
  emitted: { started: TaskRecord; finished: TaskRecord } | null = null;
  constructor(readonly deps: Record<string, unknown>) {
    EmittingDispatcher.last = this;
  }
  async start(): Promise<TaskRecord[]> {
    seq.push("dispatcher.start");
    const db = this.deps.db as Parameters<typeof createTask>[0];
    const listener = this.onEvent as (event: unknown) => void;
    const created = createTask(db, { title: "Recovered one", body: "", projectSlug: "demo", workflow: "gated", priority: 3 });
    listener({ type: "recovered", tasks: [created] });
    const started = createTask(db, { title: "Started one", body: "secret body must not leak", projectSlug: "demo", workflow: "single-pass", priority: 1 });
    listener({ type: "task_started", task: started });
    const finished = completeTask(db, started.id, "done summary", 2000);
    listener({ type: "task_finished", task: finished, outcome: { kind: "done", judgeText: "Verdict: PASS" } });
    this.emitted = { started, finished };
    return [created];
  }
  async stop(): Promise<void> {
    seq.push("dispatcher.stop");
  }
  wake(): void {}
}

/** Replays the approval events the daemon subscribed to: once when it subscribes, once more at shutdown (dropped). */
class ApprovalReplayingOrchestrator extends FakeOrchestrator {
  static last: ApprovalReplayingOrchestrator | null = null;
  listener: ((event: { type: string; approval?: unknown }) => void) | null = null;
  readonly hubApproval = { approvalId: "ap_hub", taskId: null, title: "Bash: npm test", preview: "npm test", kind: "tool", createdAt: 1 };
  constructor(deps: unknown) {
    super(deps);
    ApprovalReplayingOrchestrator.last = this;
  }
  override subscribe(listener: (event: { type: string; approval?: unknown }) => void): () => void {
    this.listener = listener;
    // Live: both brokers are already wired when the daemon subscribes.
    listener({ type: "approval_needed", approval: this.hubApproval });
    (this.approvalBroker.onResolved as (event: unknown) => void)({ approvalId: "ap_hub", taskId: null, decision: "deny", source: "timeout" });
    return () => {};
  }
  override async stop(): Promise<void> {
    // Shutdown: the dispatcher is drained by now, so this second approval is NOT delivered.
    this.listener?.({ type: "approval_needed", approval: this.hubApproval });
    await super.stop();
  }
}

/** FakeDispatcher that keeps a handle so a test can drive its approvals broker. */
class LastFakeDispatcher extends FakeDispatcher {
  static last: LastFakeDispatcher | null = null;
  constructor(deps: unknown) {
    super(deps);
    LastFakeDispatcher.last = this;
  }
}

/** Real scheduler, plus the deps it was built with. */
class DepsRecordingCronScheduler extends CronScheduler {
  static lastDeps: CronSchedulerDeps | null = null;
  constructor(deps: CronSchedulerDeps) {
    DepsRecordingCronScheduler.lastDeps = deps;
    super(deps);
  }
}

describe("lifecycle event hooks (Task 22)", () => {
  test("payload builders emit the documented slices only", () => {
    const task: TaskRecord = {
      id: "t_1",
      title: "Title",
      body: "BODY-NEVER-IN-PAYLOAD",
      projectSlug: "demo",
      workflow: "gated",
      complexity: "normal",
      waveId: null,
      status: "done",
      priority: 2,
      dependsOn: [],
      acpSessionId: "s1",
      retryAfter: null,
      failCount: 1,
      resultSummary: "ok",
      errorText: null,
      workspacePath: "/tmp/ws",
      branchName: "b",
      baseCommit: null,
      prUrl: null,
      finalDiff: null,
      finalCommits: [],
      worktreePrunedAt: null,
      createdAt: 1,
      updatedAt: 2,
      startedAt: 3,
      completedAt: 4,
    };
    expect(buildTaskStartedPayload(task)).toEqual({
      task: { id: "t_1", title: "Title", projectSlug: "demo", workflow: "gated", priority: 2 },
    });
    expect(buildTaskFinishedPayload(task, { kind: "done", judgeText: "Verdict: PASS", summary: "s" })).toEqual({
      task: {
        id: "t_1",
        title: "Title",
        projectSlug: "demo",
        status: "done",
        resultSummary: "ok",
        errorText: null,
        failCount: 1,
        startedAt: 3,
        completedAt: 4,
      },
      outcome: { kind: "done", reason: null },
    });
    expect(buildTaskFinishedPayload(task, undefined).outcome).toEqual({ kind: "unknown", reason: null });
    expect(buildTaskFinishedPayload(task, { kind: "failed", reason: "judge did not pass" }).outcome).toEqual({ kind: "failed", reason: "judge did not pass" });
    expect(JSON.stringify(buildTaskFinishedPayload(task, { kind: "done" }))).not.toContain("BODY-NEVER-IN-PAYLOAD");
    expect(buildTaskRecoveredPayload([task, { id: "t_2" }])).toEqual({ taskIds: ["t_1", "t_2"] });
    expect(buildApprovalNeededPayload({ approvalId: "ap_1", taskId: "t_1", title: "Bash: npm test", preview: "npm test" })).toEqual({
      approval: { id: "ap_1", taskId: "t_1", toolName: "Bash: npm test", summary: "npm test" },
    });
    expect(buildApprovalResolvedPayload({ approvalId: "ap_1", taskId: null, decision: "allow", source: "telegram" })).toEqual({
      approvalId: "ap_1",
      taskId: null,
      decision: "allow",
      source: "telegram",
    });
    expect(buildCronFiredPayload({ jobId: "nightly", kind: "script", status: "error", exitCode: 3 })).toEqual({
      jobId: "nightly",
      kind: "script",
      status: "error",
      exitCode: 3,
    });
    expect(buildDaemonStartedPayload({ pid: 42, version: "9.9.9", profile: "p" })).toEqual({ pid: 42, version: "9.9.9", profile: "p" });
  });

  test("buildSkillEventPayload mirrors the reflector's task events (lesson headers only)", () => {
    const proposed: ReflectionOutcome = {
      kind: "proposed",
      proposalId: "prop_1",
      lessons: [{ op: "create", scope: "profile", projectSlug: null, name: "new-skill", body: "BODY", patch: { mode: "append", text: "PATCH" } } as Lesson],
    };
    expect(buildSkillEventPayload("t_1", proposed)).toEqual({
      event: "skill_proposed",
      payload: { taskId: "t_1", proposalId: "prop_1", lessons: [{ op: "create", scope: "profile", name: "new-skill" }] },
    });
    const applied: ReflectionOutcome = {
      kind: "applied",
      applied: [{ op: "patch", skillId: "profile/s", name: "s", summary: "Retry once", ledgerId: "l1", backup: "/tmp/bak" }],
      rejected: [{ name: "x", skillId: "profile/x", reason: "oversized", ledgerId: "l2" }],
    };
    expect(buildSkillEventPayload("t_1", applied)).toEqual({
      event: "skill_learned",
      payload: {
        taskId: "t_1",
        lessons: [{ op: "patch", skillId: "profile/s", summary: "Retry once" }],
        rejected: [{ name: "x", reason: "oversized" }],
      },
    });
    expect(buildSkillEventPayload("t_1", { kind: "skipped", reason: "nothing_to_learn" })).toBeNull();
    expect(buildSkillEventPayload("t_1", { kind: "failed", reason: "boom" })).toBeNull();
  });

  test("buildCronSchedulerDeps passes onJobFired through only when given", () => {
    const base = {
      config: appConfigSchema.parse({ projects: [{ slug: "demo", paths: ["/tmp"] }] }),
      db: openDatabase(":memory:"),
      secrets: [],
      runnerFactory: () => {
        throw new Error("never");
      },
      chat: { postSystemMessage: () => {} },
      cwd: "/tmp",
    };
    expect(buildCronSchedulerDeps(base).onJobFired).toBeUndefined();
    const onJobFired = (): void => {};
    expect(buildCronSchedulerDeps({ ...base, onJobFired }).onJobFired).toBe(onJobFired);
    base.db.close();
  });

  test("the daemon fires daemon_started first (before recovery and the ready line) and kills in-flight hooks at shutdown", async () => {
    seq.length = 0;
    firedHooks = [];
    capturedHookOptions = null;
    hookAbortCalls = 0;
    const home = makeHome({ wsPort: 47397, hooks: { timeoutSec: 7 } });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        createHookDispatcher: recordingHooks,
        startWsServer: async () => ({ port: 47397, url: "http://127.0.0.1:47397", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(firedHooks).toEqual([{ event: "daemon_started", payload: { pid: process.pid, version: CLI_VERSION, profile: "test" } }]);
      // Options come from the loaded config, the home, the hub secrets (the
      // daemon token) and the redacting logger.
      expect(capturedHookOptions).toMatchObject({ homeDir: home, enabled: true, timeoutSec: 7, secrets: [readDaemonToken(home)] });
      expect(typeof (capturedHookOptions as unknown as { log: unknown }).log).toBe("function");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    expect(hookAbortCalls).toBe(1);
  });

  test("dispatcher events fire task_recovered, task_started and task_finished with the documented payloads", async () => {
    seq.length = 0;
    firedHooks = [];
    const home = makeHome({ wsPort: 47398 });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: EmittingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        createHookDispatcher: recordingHooks,
        startWsServer: async () => ({ port: 47398, url: "http://127.0.0.1:47398", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      // daemon_started fires before recovery; wait for the ready line so the
      // shutdown signal below always finds the handlers installed.
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const { started, finished } = EmittingDispatcher.last!.emitted!;
      expect(firedHooks.map((hook) => hook.event)).toEqual(["daemon_started", "task_recovered", "task_started", "task_finished"]);
      expect(firedHooks[1]!.payload).toEqual({ taskIds: [expect.any(String)] });
      expect(firedHooks[2]!.payload).toEqual(buildTaskStartedPayload(started));
      expect(firedHooks[3]!.payload).toEqual(buildTaskFinishedPayload(finished, { kind: "done" }));
      expect(JSON.stringify(firedHooks[3]!.payload)).not.toContain("Verdict");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  });

  test("approval_needed comes from the hub stream; approval_resolved from both brokers; shutdown-raised events are dropped", async () => {
    seq.length = 0;
    firedHooks = [];
    const home = makeHome({ wsPort: 47399 });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: LastFakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: ApprovalReplayingOrchestrator as unknown as typeof HubOrchestrator,
        createHookDispatcher: recordingHooks,
        startWsServer: async () => ({ port: 47399, url: "http://127.0.0.1:47399", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      // The kanban broker was wired too: settling it fires approval_resolved.
      const kanbanBroker = LastFakeDispatcher.last!.approvals as { onResolved?: (event: unknown) => void };
      expect(kanbanBroker.onResolved).toBeDefined();
      kanbanBroker.onResolved!({ approvalId: "ap_k", taskId: "t_9", decision: "allow", source: "cli" });
    } finally {
      // At shutdown the fake orchestrator replays a second hub approval: the
      // dispatcher is drained by then, so it must NOT be delivered.
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
    const approvals = firedHooks.filter((hook) => hook.event.startsWith("approval_"));
    expect(approvals).toEqual([
      {
        event: "approval_needed",
        payload: { approval: { id: "ap_hub", taskId: null, toolName: "Bash: npm test", summary: "npm test" } },
      },
      {
        event: "approval_resolved",
        payload: { approvalId: "ap_hub", taskId: null, decision: "deny", source: "timeout" },
      },
      { event: "approval_resolved", payload: { approvalId: "ap_k", taskId: "t_9", decision: "allow", source: "cli" } },
    ]);
    expect(approvals.filter((hook) => hook.event === "approval_needed")).toHaveLength(1);
  });

  test("the scheduler's onJobFired becomes cron_fired", async () => {
    seq.length = 0;
    firedHooks = [];
    DepsRecordingCronScheduler.lastDeps = null;
    const home = makeHome({ wsPort: 47401, cronJobs: [{ id: "nightly", intervalSec: 3600, prompt: "status" }] });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: DepsRecordingCronScheduler as unknown as typeof CronScheduler,
        createHookDispatcher: recordingHooks,
        startWsServer: async () => ({ port: 47401, url: "http://127.0.0.1:47401", close: async () => { seq.push("ws.close"); } }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(DepsRecordingCronScheduler.lastDeps!.onJobFired).toBeDefined();
      DepsRecordingCronScheduler.lastDeps!.onJobFired!({ jobId: "nightly", kind: "prompt", status: "ok", exitCode: null });
      expect(firedHooks).toEqual([
        { event: "daemon_started", payload: { pid: process.pid, version: CLI_VERSION, profile: "test" } },
        { event: "cron_fired", payload: { jobId: "nightly", kind: "prompt", status: "ok", exitCode: null } },
      ]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  });
});

// ---------------------------------------------------------------------------
// Task lifecycle notices broadcast (hub chat / TUI / Web UI / Telegram)
// ---------------------------------------------------------------------------

describe("kanban task lifecycle notices", () => {
  class NoticeRecordingOrchestrator extends FakeOrchestrator {
    static calls: Array<{ text: string; options?: { media?: boolean; excludeSource?: string } }> = [];
    static published: Array<{ id: number; taskId: string | null; content: string }> = [];
    postSystemMessage(text: string, options?: { media?: boolean; excludeSource?: string }): void {
      NoticeRecordingOrchestrator.calls.push(options === undefined ? { text } : { text, options });
    }
    publishMessage(message: { id: number; taskId: string | null; content: string }): void {
      NoticeRecordingOrchestrator.published.push({ id: message.id, taskId: message.taskId, content: message.content });
    }
  }

  class NoticeRecordingTelegram {
    static notices: string[] = [];
    static questions: Array<{ taskId: string; question: string }> = [];
    static startedTasks: string[] = [];
    static finishedTasks: Array<{ taskId: string; outcomeKind?: string }> = [];
    static finishedWaves: string[] = [];
    static lastDeps: Record<string, unknown> | null = null;
    static verbosityUpdates: string[] = [];
    static languageUpdates: string[] = [];
    constructor(deps: unknown) {
      NoticeRecordingTelegram.lastDeps = deps as Record<string, unknown>;
    }
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
    updateSecrets(_secrets: string[]): void {}
    updateVerbosity(verbosity: string): void {
      NoticeRecordingTelegram.verbosityUpdates.push(verbosity);
    }
    updateLanguage(language: string): void {
      NoticeRecordingTelegram.languageUpdates.push(language);
    }
    onTaskStarted(task: TaskRecord): void {
      NoticeRecordingTelegram.startedTasks.push(task.id);
    }
    onTaskFinished(task: TaskRecord, outcomeKind?: string): void {
      NoticeRecordingTelegram.finishedTasks.push({ taskId: task.id, outcomeKind });
    }
    onWaveFinished(summary: { waveId: string }): void {
      NoticeRecordingTelegram.finishedWaves.push(summary.waveId);
    }
    async sendNotice(text: string): Promise<boolean> {
      NoticeRecordingTelegram.notices.push(text);
      return true;
    }
    async sendTaskQuestion(taskId: string, question: string): Promise<boolean> {
      NoticeRecordingTelegram.questions.push({ taskId, question });
      return true;
    }
  }

  class FakeBot {
    constructor(_token: string) {}
  }

  class ControlledDispatcher {
    approvals: Record<string, unknown> = {};
    onEvent?: (event: unknown) => void;
    onError?: unknown;
    static last: ControlledDispatcher | null = null;
    constructor(readonly deps: Record<string, unknown>) {
      ControlledDispatcher.last = this;
    }
    async start(): Promise<TaskRecord[]> {
      return [];
    }
    async stop(): Promise<void> {}
    wake(): void {}
    async runPipeline(task: TaskRecord): Promise<unknown> {
      return await (this.deps.pipeline as (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<unknown>)(
        task,
        { signal: new AbortController().signal },
      );
    }
  }

  class SinglePassDoneRunner {
    constructor(_options: AgyAcpRunnerOptions) {}
    async startSession(): Promise<StartSessionResult> {
      return { sessionId: "s_worker", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
    }
    async loadSession(): Promise<StartSessionResult> {
      throw new Error("not used");
    }
    async sendPrompt(sessionId: string): Promise<AcpTurnResult> {
      return { sessionId, stopReason: "end_turn", text: "finished cleanly", cancelled: false };
    }
    async cancel(): Promise<void> {}
    async closeSession(): Promise<void> {}
    async close(): Promise<void> {}
  }

  function initMinimalGitRepo(dir: string): void {
    const git = (args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    };
    git(["init", "--initial-branch=main"]);
    git(["config", "user.name", "Tests"]);
    git(["config", "user.email", "tests@example.invalid"]);
    writeFileSync(join(dir, "README.md"), "# demo\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "initial"]);
  }

  test("recovered, task_started and worker notify route via postSystemMessage/publishMessage without DB duplicates; blocked excludes Telegram", async () => {
    NoticeRecordingOrchestrator.calls = [];
    NoticeRecordingOrchestrator.published = [];
    NoticeRecordingTelegram.notices = [];
    NoticeRecordingTelegram.questions = [];
    const home = makeHome({ wsPort: 47402 });
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-git-"));
    tempDirs.push(repo);
    initMinimalGitRepo(repo);
    writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [repo] }], wsPort: 47402 }));
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: SinglePassDoneRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: ControlledDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: NoticeRecordingOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47402, url: "http://127.0.0.1:47402", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ControlledDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      const task = createTask(db, { title: "Ship notices", body: "", projectSlug: "demo", workflow: "single-pass" });
      const recoveredMsg = appendMessage(db, { taskId: null, role: "assistant", source: "system", content: "Recovered 1 task(s) after daemon restart" });

      dispatcher.onEvent?.({ type: "recovered", tasks: [task], message: recoveredMsg });
      dispatcher.onEvent?.({ type: "task_started", task });
      await dispatcher.runPipeline(task);
      dispatcher.onEvent?.({ type: "task_finished", task: { ...task, resultSummary: "Need clarification" }, outcome: { kind: "blocked" } });
      dispatcher.onEvent?.({ type: "task_finished", task: { ...task, resultSummary: null }, outcome: { kind: "blocked" } });

      // Pre-persisted messages (recovered + worker notify) use publishMessage so no second DB row is written.
      expect(NoticeRecordingOrchestrator.published).toHaveLength(2);
      expect(NoticeRecordingOrchestrator.published[0]).toEqual({
        id: recoveredMsg.id,
        taskId: null,
        content: "Recovered 1 task(s) after daemon restart",
      });
      expect(NoticeRecordingOrchestrator.published[1]?.taskId).toBe(task.id);
      expect(NoticeRecordingOrchestrator.published[1]?.content).toStartWith(`Task ${task.id} done (demo): Ship notices`);
      expect(NoticeRecordingOrchestrator.published[1]?.content).toContain("finished cleanly");
      // Events without a prior DB insert use postSystemMessage.
      expect(NoticeRecordingOrchestrator.calls).toEqual([
        { text: `▶ Task ${task.id} started (demo): Ship notices` },
        {
          text: `⏸ Task ${task.id} blocked (demo): Need clarification`,
          options: { excludeSource: "telegram" },
        },
        {
          text: `⏸ Task ${task.id} blocked (demo): needs input`,
          options: { excludeSource: "telegram" },
        },
      ]);
      const allMessages = listMessagesSince(db, 0);
      expect(allMessages.filter((m) => m.content === "Recovered 1 task(s) after daemon restart")).toHaveLength(1);
      expect(allMessages.filter((m) => m.taskId === task.id && m.content.startsWith(`Task ${task.id} done`))).toHaveLength(1);
      // No duplicate direct Telegram notices when postSystemMessage/publishMessage handles broadcasting.
      expect(NoticeRecordingTelegram.notices).toEqual([]);
      expect(NoticeRecordingTelegram.questions).toEqual([
        { taskId: task.id, question: "Need clarification" },
        { taskId: task.id, question: "" },
      ]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("falls back to postSystemMessage when recovered event omits message, and to telegram.sendNotice when orchestrator lacks both", async () => {
    NoticeRecordingOrchestrator.calls = [];
    NoticeRecordingOrchestrator.published = [];
    NoticeRecordingTelegram.notices = [];
    NoticeRecordingTelegram.questions = [];
    const home = makeHome({ wsPort: 47403 });
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: ControlledDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47403, url: "http://127.0.0.1:47403", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ControlledDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      const task = createTask(db, { title: "Fallback task", body: "", projectSlug: "demo", workflow: "single-pass" });

      dispatcher.onEvent?.({ type: "recovered", tasks: [task] });
      dispatcher.onEvent?.({ type: "task_started", task });
      dispatcher.onEvent?.({ type: "task_finished", task: { ...task, resultSummary: "Which port?" }, outcome: { kind: "blocked" } });

      expect(NoticeRecordingTelegram.notices).toEqual([
        "Recovered 1 interrupted task(s) -> ready",
        `▶ Task ${task.id} started (demo): Fallback task`,
      ]);
      expect(NoticeRecordingTelegram.questions).toEqual([{ taskId: task.id, question: "Which port?" }]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("real HubOrchestrator with dispatcher recovered + worker notify persists exactly 1 DB row each and emits to listeners", async () => {
    const home = makeHome({ wsPort: 47404 });
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-dedup-"));
    tempDirs.push(repo);
    initMinimalGitRepo(repo);
    writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [repo] }], wsPort: 47404 }));
    const log: string[] = [];
    const { HubOrchestrator: RealHubOrchestrator } = await import("../src/hub/orchestrator");
    const { KanbanDispatcher: RealKanbanDispatcher } = await import("../src/kanban/dispatcher");
    const received: Array<{ id: number; taskId: string | null; content: string }> = [];
    let realDb: Parameters<typeof listMessagesSince>[0] | null = null;
    let recoveredTaskId = "";

    class SubscribingOrchestrator extends RealHubOrchestrator {
      constructor(deps: ConstructorParameters<typeof RealHubOrchestrator>[0]) {
        super(deps);
        realDb = deps.db;
        this.subscribe((event) => {
          if (event.type === "message") {
            received.push({ id: event.message.id, taskId: event.message.taskId, content: event.message.content });
          }
        }, { source: "cli" });
      }
    }

    class SeedingDispatcher extends RealKanbanDispatcher {
      constructor(deps: ConstructorParameters<typeof RealKanbanDispatcher>[0]) {
        super(deps);
        const task = createTask(deps.db, { title: "Interrupted dedup", body: "", projectSlug: "demo", workflow: "single-pass" });
        recoveredTaskId = task.id;
        deps.db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [task.id]);
      }
    }

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: SinglePassDoneRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: SeedingDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: SubscribingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({ port: 47404, url: "http://127.0.0.1:47404", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      await pollUntil(() => received.some((m) => m.content.startsWith(`Task ${recoveredTaskId} done`)));

      const all = listMessagesSince(realDb!, 0);
      expect(all.filter((m) => m.content === "Recovered 1 task(s) after daemon restart")).toHaveLength(1);
      const doneInDb = all.filter((m) => m.content.startsWith(`Task ${recoveredTaskId} done`));
      expect(doneInDb).toHaveLength(1);
      expect(doneInDb[0]!.content).toContain("(demo): Interrupted dedup");
      expect(doneInDb[0]!.content).toContain("finished cleanly");
      expect(received.filter((m) => m.content === "Recovered 1 task(s) after daemon restart")).toHaveLength(1);
      expect(received.filter((m) => m.content.startsWith(`Task ${recoveredTaskId} done`))).toHaveLength(1);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("blocked task emits the single blockTask DB row to non-telegram listeners and calls sendTaskQuestion once", async () => {
    NoticeRecordingTelegram.notices = [];
    NoticeRecordingTelegram.questions = [];
    const home = makeHome({ wsPort: 47405 });
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];
    const { HubOrchestrator: RealHubOrchestrator } = await import("../src/hub/orchestrator");
    const cliEvents: Array<{ id: number; taskId: string | null; content: string }> = [];
    const telegramEvents: Array<{ id: number; taskId: string | null; content: string }> = [];

    class SubscribingOrchestrator extends RealHubOrchestrator {
      constructor(deps: ConstructorParameters<typeof RealHubOrchestrator>[0]) {
        super(deps);
        this.subscribe((event) => {
          if (event.type === "message") {
            cliEvents.push({ id: event.message.id, taskId: event.message.taskId, content: event.message.content });
          }
        }, { source: "cli" });
        this.subscribe((event) => {
          if (event.type === "message") {
            telegramEvents.push({ id: event.message.id, taskId: event.message.taskId, content: event.message.content });
          }
        }, { source: "telegram" });
      }
    }

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: ControlledDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: SubscribingOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47405, url: "http://127.0.0.1:47405", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ControlledDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      const task = createTask(db, { title: "Needs answer", body: "", projectSlug: "demo", workflow: "single-pass" });
      const blocked = blockTask(db, task.id, "Which branch?");

      dispatcher.onEvent?.({ type: "task_finished", task: blocked, outcome: { kind: "blocked" } });

      const allRows = listMessagesSince(db, 0);
      expect(allRows).toHaveLength(1);
      expect(allRows[0]!.taskId).toBe(task.id);
      expect(allRows[0]!.content).toBe("Which branch?");
      expect(cliEvents).toEqual([{ id: allRows[0]!.id, taskId: task.id, content: "Which branch?" }]);
      expect(telegramEvents).toEqual([]);
      expect(NoticeRecordingTelegram.notices).toEqual([]);
      expect(NoticeRecordingTelegram.questions).toEqual([{ taskId: task.id, question: "Which branch?" }]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("passes telegram.verbosity from config to TelegramChannel and updates it on reload", async () => {
    NoticeRecordingTelegram.lastDeps = null;
    NoticeRecordingTelegram.verbosityUpdates = [];
    NoticeRecordingTelegram.languageUpdates = [];
    const home = makeHome({ wsPort: 47406 });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        profile: "test",
        projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
        wsPort: 47406,
        telegram: { verbosity: "quiet", language: "ru" },
      }),
    );
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];
    let reloadFn: (() => unknown) | undefined;

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: ControlledDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async (opts) => {
          reloadFn = opts.reloadConfig;
          return { port: 47406, url: "http://127.0.0.1:47406", close: async () => {} };
        },
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const capturedDeps = NoticeRecordingTelegram.lastDeps as Record<string, unknown> | null;
      expect(capturedDeps?.verbosity).toBe("quiet");
      expect(capturedDeps?.language).toBe("ru");

      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          profile: "test",
          projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
          wsPort: 47406,
          telegram: { verbosity: "verbose", language: "zh-cn" },
        }),
      );
      reloadFn?.();
      expect(NoticeRecordingTelegram.verbosityUpdates).toEqual(["verbose"]);
      expect(NoticeRecordingTelegram.languageUpdates).toEqual(["zh-cn"]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("approval request sends only the interactive inline-button prompt to Telegram while recording text notice in hub.db and CLI", async () => {
    const home = makeHome({ wsPort: 47406 });
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-approval-"));
    tempDirs.push(repo);
    initMinimalGitRepo(repo);
    writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [repo] }], wsPort: 47406 }));
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];

    const { Bot: RealBot } = await import("grammy");
    const { HubOrchestrator: RealHubOrchestrator } = await import("../src/hub/orchestrator");
    const { KanbanDispatcher: RealKanbanDispatcher } = await import("../src/kanban/dispatcher");
    const { TelegramChannel: RealTelegramChannel } = await import("../src/channels/telegram");
    const { setHubState } = await import("../src/db");

    const sentPayloads: Array<Record<string, unknown>> = [];
    let nextMessageId = 500;
    const BOT_INFO = {
      id: 42,
      is_bot: true as const,
      first_name: "Test",
      username: "herald_test_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_guest_queries: false,
      supports_inline_queries: false,
      needs_inline_query_location: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      has_topic_sidebar: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    };

    class MockTransportBot extends RealBot {
      constructor(token: string) {
        super(token);
        const handler = async (
          _prev: unknown,
          method: string,
          payload: unknown,
          signal?: AbortSignal,
        ): Promise<{ ok: true; result: unknown }> => {
          const record = (payload ?? {}) as Record<string, unknown>;
          if (method === "getMe") return { ok: true, result: BOT_INFO };
          if (method === "deleteWebhook") return { ok: true, result: true };
          if (method === "sendMessage") {
            sentPayloads.push(record);
            const messageId = nextMessageId++;
            return {
              ok: true,
              result: { message_id: messageId, chat: { id: Number(record.chat_id) }, date: 1700000000, text: String(record.text ?? "") },
            };
          }
          if (method === "getUpdates") {
            if (!signal?.aborted) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 25);
                signal?.addEventListener("abort", () => {
                  clearTimeout(timer);
                  resolve();
                }, { once: true });
              });
            }
            return { ok: true, result: [] };
          }
          return { ok: true, result: true };
        };
        this.api.config.use(handler as unknown as Parameters<typeof this.api.config.use>[0]);
      }
    }

    const cliMessages: Array<{ id: number; taskId: string | null; content: string }> = [];
    const unscopedMessages: Array<{ id: number; taskId: string | null; content: string }> = [];
    let realDb: Parameters<typeof listMessagesSince>[0] | null = null;
    let lastDispatcher: DirectPipelineDispatcher | null = null;

    class DirectPipelineDispatcher extends RealKanbanDispatcher {
      readonly rawDeps: ConstructorParameters<typeof RealKanbanDispatcher>[0];
      constructor(deps: ConstructorParameters<typeof RealKanbanDispatcher>[0]) {
        super(deps);
        this.rawDeps = deps;
        lastDispatcher = this;
      }
      async runPipeline(task: TaskRecord): Promise<unknown> {
        return await this.rawDeps.pipeline(task, { signal: new AbortController().signal });
      }
    }

    class SubscribingOrchestrator extends RealHubOrchestrator {
      constructor(deps: ConstructorParameters<typeof RealHubOrchestrator>[0]) {
        super(deps);
        realDb = deps.db;
        setHubState(deps.db, "telegram_chat_id", "777000");
        this.subscribe((event) => {
          if (event.type === "message") {
            cliMessages.push({ id: event.message.id, taskId: event.message.taskId, content: event.message.content });
          }
        }, { source: "cli" });
        this.subscribe((event) => {
          if (event.type === "message") {
            unscopedMessages.push({ id: event.message.id, taskId: event.message.taskId, content: event.message.content });
          }
        });
      }
    }

    class PermissionRequestRunner {
      constructor(_options: AgyAcpRunnerOptions) {}
      async startSession(): Promise<StartSessionResult> {
        return { sessionId: "s_worker", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
      }
      async loadSession(): Promise<StartSessionResult> {
        throw new Error("not used");
      }
      async sendPrompt(sessionId: string, _prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
        const decision = await opts?.onPermissionRequest?.({
          sessionId,
          requestId: "req_1",
          toolCallId: "tc_1",
          title: "run shell",
          kind: "tool",
          preview: "echo hi",
          reason: "needs check",
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
          signal: new AbortController().signal,
        });
        return { sessionId, stopReason: "end_turn", text: `done:${decision}`, cancelled: false };
      }
      async cancel(): Promise<void> {}
      async closeSession(): Promise<void> {}
      async close(): Promise<void> {}
    }

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: PermissionRequestRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: DirectPipelineDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: SubscribingOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: RealTelegramChannel as unknown as typeof TelegramChannel,
        Bot: MockTransportBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47406, url: "http://127.0.0.1:47406", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = lastDispatcher!;
      const task = createTask(realDb!, { title: "Needs approval", body: "", projectSlug: "demo", workflow: "single-pass" });

      const run = dispatcher.runPipeline(task);
      await pollUntil(() => getTask(realDb!, task.id)?.status === "waiting_approval");
      await pollUntil(() => sentPayloads.length > 0);
      // Give any queued duplicate plain-text sendMessage a chance to flush before asserting.
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(sentPayloads).toHaveLength(1);
      const sentText = String(sentPayloads[0]!.text ?? "");
      expect(sentText).toContain("Approval required");
      expect(sentText).toContain("run shell");
      expect(sentText).not.toContain("Approval needed for");
      expect(sentPayloads[0]!.reply_markup).toBeDefined();

      const allRows = listMessagesSince(realDb!, 0);
      const approvalRows = allRows.filter(
        (m) => m.taskId === task.id && m.content.startsWith("Approval needed for run shell"),
      );
      expect(approvalRows).toHaveLength(1);
      expect(approvalRows[0]!.content).toContain("herald task approve");
      expect(cliMessages.filter((m) => m.id === approvalRows[0]!.id)).toHaveLength(1);
      expect(unscopedMessages.filter((m) => m.id === approvalRows[0]!.id)).toHaveLength(1);

      const pending = dispatcher.approvals.listPending();
      expect(pending).toHaveLength(1);
      dispatcher.resolveApproval(pending[0]!.approvalId, true, "cli");
      await run;
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("falls back without sending plain-text approval duplicate to telegram.sendNotice when orchestrator lacks publishMessage/postSystemMessage", async () => {
    NoticeRecordingTelegram.notices = [];
    NoticeRecordingTelegram.questions = [];
    const home = makeHome({ wsPort: 47407 });
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-approval-fallback-"));
    tempDirs.push(repo);
    initMinimalGitRepo(repo);
    writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", projects: [{ slug: "demo", paths: [repo] }], wsPort: 47407 }));
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];

    const { KanbanDispatcher: RealKanbanDispatcher } = await import("../src/kanban/dispatcher");
    let lastDispatcher: DirectPipelineDispatcher | null = null;
    let realDb: Parameters<typeof listMessagesSince>[0] | null = null;

    class DirectPipelineDispatcher extends RealKanbanDispatcher {
      readonly rawDeps: ConstructorParameters<typeof RealKanbanDispatcher>[0];
      constructor(deps: ConstructorParameters<typeof RealKanbanDispatcher>[0]) {
        super(deps);
        this.rawDeps = deps;
        realDb = deps.db;
        lastDispatcher = this;
      }
      async runPipeline(task: TaskRecord): Promise<unknown> {
        return await this.rawDeps.pipeline(task, { signal: new AbortController().signal });
      }
    }

    class PermissionRequestRunner {
      constructor(_options: AgyAcpRunnerOptions) {}
      async startSession(): Promise<StartSessionResult> {
        return { sessionId: "s_worker", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
      }
      async loadSession(): Promise<StartSessionResult> {
        throw new Error("not used");
      }
      async sendPrompt(sessionId: string, _prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
        await opts?.onPermissionRequest?.({
          sessionId,
          requestId: "req_1",
          toolCallId: "tc_1",
          title: "run shell",
          kind: "tool",
          preview: "echo hi",
          reason: "needs check",
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
          signal: new AbortController().signal,
        });
        return { sessionId, stopReason: "end_turn", text: "done", cancelled: false };
      }
      async cancel(): Promise<void> {}
      async closeSession(): Promise<void> {}
      async close(): Promise<void> {}
    }

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: PermissionRequestRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: DirectPipelineDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47407, url: "http://127.0.0.1:47407", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = lastDispatcher!;
      const task = createTask(realDb!, { title: "Fallback approval", body: "", projectSlug: "demo", workflow: "single-pass" });

      const run = dispatcher.runPipeline(task);
      await pollUntil(() => getTask(realDb!, task.id)?.status === "waiting_approval");

      expect(NoticeRecordingTelegram.notices).toEqual([]);
      const allRows = listMessagesSince(realDb!, 0);
      expect(allRows.some((m) => m.taskId === task.id && m.content.startsWith("Approval needed for run shell"))).toBe(true);

      const pending = dispatcher.approvals.listPending();
      dispatcher.resolveApproval(pending[0]!.approvalId, true, "cli");
      await run;
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("runDaemon forwards task_started, task_finished, and wave_finished to Telegram live progress hooks", async () => {
    NoticeRecordingOrchestrator.calls = [];
    NoticeRecordingOrchestrator.published = [];
    NoticeRecordingTelegram.startedTasks = [];
    NoticeRecordingTelegram.finishedTasks = [];
    NoticeRecordingTelegram.finishedWaves = [];
    const home = makeHome({ wsPort: 47408 });
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=123456789:FAKE_TOKEN_FOR_TESTS_ONLY\n");
    const log: string[] = [];

    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: ControlledDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: NoticeRecordingOrchestrator as unknown as typeof HubOrchestrator,
        TelegramChannel: NoticeRecordingTelegram as unknown as typeof TelegramChannel,
        Bot: FakeBot as unknown as typeof Bot,
        startWsServer: async () => ({ port: 47408, url: "http://127.0.0.1:47408", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = ControlledDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];

      // Standalone task start + finish.
      const solo = createTask(db, { title: "Solo progress", body: "", projectSlug: "demo", workflow: "single-pass" });
      dispatcher.onEvent?.({ type: "task_started", task: solo });
      const soloDone = completeTask(db, solo.id, "ok", 2000);
      dispatcher.onEvent?.({ type: "task_finished", task: soloDone, outcome: { kind: "done" } });

      // 2-task wave: first task triggers onTaskFinished, second (final) triggers onWaveFinished without double onTaskFinished.
      const w1 = createTask(db, { title: "Wave A", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_hook" });
      const w2 = createTask(db, { title: "Wave B", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_hook" });
      dispatcher.onEvent?.({ type: "task_started", task: w1 });
      const w1Done = completeTask(db, w1.id, "ok", 2010);
      dispatcher.onEvent?.({ type: "task_finished", task: w1Done, outcome: { kind: "done" } });
      dispatcher.onEvent?.({ type: "task_started", task: w2 });
      const w2Done = completeTask(db, w2.id, "ok", 2020);
      dispatcher.onEvent?.({ type: "task_finished", task: w2Done, outcome: { kind: "done" } });

      expect(NoticeRecordingTelegram.startedTasks).toEqual([solo.id, w1.id, w2.id]);
      expect(NoticeRecordingTelegram.finishedTasks).toEqual([
        { taskId: solo.id, outcomeKind: "done" },
        { taskId: w1.id, outcomeKind: "done" },
      ]);
      expect(NoticeRecordingTelegram.finishedWaves).toEqual(["w_hook"]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);
});

describe("MCP role-scoped server wiring", () => {
  class McpGatedDispatcher {
    approvals = { hasPending: () => false };
    onEvent?: (event: unknown) => void;
    onError?: unknown;
    static last: McpGatedDispatcher | null = null;
    constructor(readonly deps: Record<string, unknown>) {
      McpGatedDispatcher.last = this;
    }
    get inProgress(): number {
      return 0;
    }
    async start(): Promise<TaskRecord[]> {
      return [];
    }
    async stop(): Promise<void> {}
    wake(): void {}
    async runPipeline(task: TaskRecord): Promise<unknown> {
      return await (this.deps.pipeline as (task: TaskRecord, opts: { signal: AbortSignal }) => Promise<unknown>)(
        task,
        { signal: new AbortController().signal },
      );
    }
    finish(outcome: Record<string, unknown>): TaskRecord {
      const db = this.deps.db as Parameters<typeof createTask>[0];
      const task = createTask(db, { title: "Reflect MCP", body: "", projectSlug: "demo", workflow: "gated" });
      const finished = completeTask(db, task.id, "Worker text", 2000);
      this.onEvent?.({ type: "task_finished", task: finished, outcome });
      return finished;
    }
  }

  class McpScriptedRunner {
    static instances: McpScriptedRunner[] = [];
    readonly startCalls: StartSessionOptions[] = [];
    readonly loadCalls: { sessionId: string; cwd: string; opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] } }[] = [];
    constructor(readonly options: AgyAcpRunnerOptions) {
      McpScriptedRunner.instances.push(this);
    }
    async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
      this.startCalls.push(opts);
      return { sessionId: `s_${this.options.name ?? "anon"}`, agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: false };
    }
    async loadSession(
      sessionId: string,
      cwd: string,
      opts?: { systemPromptAppend?: string; mcpServers?: acp.McpServer[] },
    ): Promise<StartSessionResult> {
      this.loadCalls.push({ sessionId, cwd, opts });
      return { sessionId, agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: false };
    }
    async sendPrompt(sessionId: string): Promise<AcpTurnResult> {
      if (this.options.name === "judge") {
        return { sessionId, stopReason: "end_turn", text: "Verdict: PASS", cancelled: false };
      }
      if (this.options.name === "reflector") {
        return { sessionId, stopReason: "end_turn", text: JSON.stringify({ candidates: [], reason: "none" }), cancelled: false };
      }
      return { sessionId, stopReason: "end_turn", text: "ok", cancelled: false };
    }
    async cancel(): Promise<void> {}
    async closeSession(): Promise<void> {}
    async close(): Promise<void> {}
  }

  function initGitRepo(dir: string): void {
    const git = (args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    };
    git(["init", "--initial-branch=main"]);
    git(["config", "user.name", "Tests"]);
    git(["config", "user.email", "tests@example.invalid"]);
    writeFileSync(join(dir, "README.md"), "# demo\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "initial"]);
  }

  test("wires profile hub, merged worker/judge, empty cron/reflector/curator, onWarning, mcpCount, and redacted log", async () => {
    seq.length = 0;
    McpScriptedRunner.instances = [];
    McpGatedDispatcher.last = null;
    DepsRecordingCronScheduler.lastDeps = null;
    capturedOrchestratorDeps = null;
    capturedCuratorDeps = null;
    let wsOptions: Record<string, unknown> | null = null;

    const MCP_TOKEN = "mcp-tok-super-secret-value";
    const MCP_URL_KEY = "mcp-url-secret-key-value";
    const SECRET_HOST = "mcp-secret.example";
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-mcp-repo-"));
    tempDirs.push(repo);
    initGitRepo(repo);

    const home = makeHome({
      wsPort: 47406,
      cronJobs: [{ id: "nightly", intervalSec: 3600, prompt: "status" }],
      mcpServers: [
        { name: "hub-only", type: "stdio", command: "node", args: ["hub.js"], roles: ["hub"] },
        {
          name: "shared-override",
          type: "stdio",
          command: "node",
          args: ["shared.js"],
          env: { API_TOKEN: "${MCP_TOKEN}" },
          roles: ["hub", "worker", "judge"],
        },
        {
          name: "worker-only",
          type: "http",
          url: `https://${SECRET_HOST}/mcp?k=\${MCP_URL_KEY}`,
          headers: { Authorization: "Bearer ${MCP_TOKEN}" },
          roles: ["worker"],
        },
        { name: "judge-only", type: "stdio", command: "node", args: ["judge.js"], roles: ["judge"] },
        {
          name: "missing-var",
          type: "stdio",
          command: "node",
          args: ["missing.js"],
          env: { KEY: "${UNSET_MCP_VAR}" },
          roles: ["hub", "worker"],
        },
      ],
      projects: [
        {
          slug: "demo",
          paths: [repo],
          mcpServers: [
            { name: "shared-override", type: "stdio", command: "node", args: ["disabled.js"], enabled: false, roles: ["hub", "worker", "judge"] },
            { name: "project-worker", type: "stdio", command: "node", args: ["proj-w.js"], roles: ["worker"] },
            { name: "project-judge", type: "stdio", command: "node", args: ["proj-j.js"], roles: ["judge"] },
            { name: "project-hub", type: "stdio", command: "node", args: ["proj-h.js"], roles: ["hub"] },
          ],
        },
      ],
    });
    writeFileSync(join(home, ".env"), `MCP_TOKEN=${MCP_TOKEN}\nMCP_URL_KEY=${MCP_URL_KEY}\n`);

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: McpScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: McpGatedDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: DepsRecordingCronScheduler as unknown as typeof CronScheduler,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as Record<string, unknown>;
          return { port: 47406, url: "http://127.0.0.1:47406", close: async () => {} };
        },
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));

      // 1. HubOrchestrator gets profile "hub" servers only (no project-hub, no missing-var, no worker/judge).
      const hubMcp = (capturedOrchestratorDeps!.mcpServers as acp.McpServer[] | undefined) ?? [];
      expect(hubMcp.map((s) => s.name)).toEqual(["hub-only", "shared-override"]);
      const sharedForHub = hubMcp.find((s) => s.name === "shared-override") as { env: Array<{ name: string; value: string }> };
      expect(sharedForHub.env).toEqual([{ name: "API_TOKEN", value: MCP_TOKEN }]);

      // 2. CronScheduler uses the shared runnerFactory with NO mcpServers.
      const cronRunner = DepsRecordingCronScheduler.lastDeps!.runnerFactory() as unknown as McpScriptedRunner;
      expect("mcpServers" in DepsRecordingCronScheduler.lastDeps!).toBe(false);
      await cronRunner.startSession({ cwd: home });
      expect(cronRunner.startCalls[0]!.mcpServers).toBeUndefined();

      // 3. Worker & judge get merged profile+project role-scoped servers (shared-override disabled by project).
      const dispatcher = McpGatedDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];
      const task = createTask(db, { title: "Check MCP", body: "", projectSlug: "demo", workflow: "gated" });
      await dispatcher.runPipeline(task);

      const workerRunner = McpScriptedRunner.instances.find((r) => r.options.name === "worker")!;
      const judgeRunner = McpScriptedRunner.instances.find((r) => r.options.name === "judge")!;
      expect((workerRunner.startCalls[0]!.mcpServers ?? []).map((s) => s.name)).toEqual(["worker-only", "project-worker"]);
      expect((judgeRunner.startCalls[0]!.mcpServers ?? []).map((s) => s.name)).toEqual(["judge-only", "project-judge"]);

      // 4. Reflector and curator receive no MCP servers ([] effective).
      dispatcher.finish({ kind: "done", summary: "done", judgeText: "Verdict: PASS" });
      await pollUntil(() => McpScriptedRunner.instances.some((r) => r.options.name === "reflector"));
      const reflectorRunner = McpScriptedRunner.instances.find((r) => r.options.name === "reflector")!;
      await pollUntil(() => reflectorRunner.startCalls.length > 0);
      expect(reflectorRunner.startCalls[0]!.mcpServers).toBeUndefined();

      const curatorRunner = capturedCuratorDeps!.runnerFactory!() as unknown as McpScriptedRunner;
      await curatorRunner.startSession({ cwd: home });
      expect(curatorRunner.startCalls[0]!.mcpServers).toBeUndefined();

      // 5. All AgyAcpRunner instances receive redacted onWarning wired to log.
      for (const instance of McpScriptedRunner.instances) {
        expect(typeof instance.options.onWarning).toBe("function");
      }
      workerRunner.options.onWarning!(`skipped with ${MCP_TOKEN}`);
      expect(log.some((line) => line.includes("skipped with [REDACTED]"))).toBe(true);

      // 6. ws meta receives mcpCount matching countEnabledMcpServers(config).
      // Enabled unique names: hub-only, shared-override, worker-only, judge-only, missing-var, project-worker, project-judge, project-hub = 8.
      expect((wsOptions!.meta as { mcpCount?: number }).mcpCount).toBe(8);

      // 7. Log contains redacted count summary & missing-var warning, never secret values/URLs.
      const fullLog = log.join("\n");
      expect(fullLog).toContain("mcp: 8 enabled server(s)");
      expect(fullLog).toContain("missing-var");
      expect(fullLog).toContain("UNSET_MCP_VAR");
      expect(fullLog).not.toContain(MCP_TOKEN);
      expect(fullLog).not.toContain(MCP_URL_KEY);
      expect(fullLog).not.toContain(SECRET_HOST);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("closes both worker and judge ACP runners after a task finishes or throws", async () => {
    class ClosingScriptedRunner {
      static instances: ClosingScriptedRunner[] = [];
      closeCalls = 0;
      constructor(public options: Record<string, unknown>) {
        ClosingScriptedRunner.instances.push(this);
      }
      async startSession() {
        return { sessionId: `sess_${this.options.name}`, loadSessionSupported: false, systemPromptAppendSupported: false };
      }
      async loadSession() {
        return { sessionId: `sess_${this.options.name}`, loadSessionSupported: false, systemPromptAppendSupported: false };
      }
      async sendPrompt() {
        return { text: "Verdict: PASS", stopReason: "end_turn" };
      }
      async cancel() {}
      async closeSession() {}
      async close() {
        this.closeCalls += 1;
        if (this.options.name === "judge" && ClosingScriptedRunner.instances.length >= 4) {
          throw new Error("simulated close failure");
        }
      }
    }

    ClosingScriptedRunner.instances = [];
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-close-"));
    tempDirs.push(repo);
    initGitRepo(repo);
    const home = makeHome({
      wsPort: 47407,
      projects: [{ slug: "demo", paths: [repo] }],
    });
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        AgyAcpRunner: ClosingScriptedRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: McpGatedDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47407, url: "http://127.0.0.1:47407", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const dispatcher = McpGatedDispatcher.last!;
      const db = dispatcher.deps.db as Parameters<typeof createTask>[0];

      // 1. Normal completion closes both worker and judge runners.
      const okTask = createTask(db, { title: "Close on done", body: "", projectSlug: "demo", workflow: "gated" });
      await dispatcher.runPipeline(okTask);
      const worker1 = ClosingScriptedRunner.instances.find((r) => r.options.name === "worker")!;
      const judge1 = ClosingScriptedRunner.instances.find((r) => r.options.name === "judge")!;
      expect(worker1.closeCalls).toBe(1);
      expect(judge1.closeCalls).toBe(1);

      // 2. Failing task (and throwing judge.close) still closes both runners without rejecting.
      const badTask = createTask(db, { title: "Close on error", body: "", projectSlug: "demo", workflow: "gated" });
      const before = ClosingScriptedRunner.instances.length;
      await dispatcher.runPipeline({ ...badTask, workspacePath: "/nonexistent/herald/missing-dir" });
      const batch = ClosingScriptedRunner.instances.slice(before);
      const worker2 = batch.find((r) => r.options.name === "worker")!;
      const judge2 = batch.find((r) => r.options.name === "judge")!;
      expect(worker2.closeCalls).toBe(1);
      expect(judge2.closeCalls).toBe(1);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);
});

describe("daemon unified reloadConfig and setHubModel", () => {
  class SpySupervisorPool extends WarmSupervisorPool {
    static last: SpySupervisorPool | null = null;
    resetCalls = 0;
    closeCalls = 0;
    private closing = false;
    constructor(opts: WarmSupervisorPoolOptions) {
      super(opts);
      SpySupervisorPool.last = this;
    }
    override async reset(): Promise<void> {
      if (!this.closing) this.resetCalls += 1;
      await super.reset();
    }
    override async close(): Promise<void> {
      this.closeCalls += 1;
      this.closing = true;
      try {
        await super.close();
      } finally {
        this.closing = false;
      }
    }
  }

  test("reloadConfig updates live config/meta/orchestrator atomically and rejects bad configs without mutation", async () => {
    const repo1 = mkdtempSync(join(tmpdir(), "herald-daemon-reload-r1-"));
    const repo2 = mkdtempSync(join(tmpdir(), "herald-daemon-reload-r2-"));
    tempDirs.push(repo1, repo2);
    const home = makeHome({
      wsPort: 47408,
      projects: [{ slug: "alpha", paths: [repo1] }],
      models: { hub: "gemini-4-hydrogen-low" },
    });

    const updatedConfigs: Array<{ config: { models: { hub: string }; projects: Array<{ slug: string }> }; mcpCount: number }> = [];
    const updatedOrchSecrets: string[][] = [];
    class ReloadAwareOrchestrator {
      approvalBroker = { onResolved: undefined as unknown };
      constructor(deps: Record<string, unknown>) {
        capturedOrchestratorDeps = deps;
      }
      updateConfig(nextConfig: { models: { hub: string }; projects: Array<{ slug: string }> }, nextMcp?: unknown[]) {
        updatedConfigs.push({ config: nextConfig, mcpCount: nextMcp?.length ?? 0 });
      }
      updateSecrets(secrets: string[]) {
        updatedOrchSecrets.push([...secrets]);
      }
      subscribe() {
        return () => {};
      }
      async stop() {}
    }

    const createdSchedulers: Array<{
      secrets: string[];
      projectSlugs: string[];
      updatedSecrets: string[][];
      updatedProjectSlugs: string[][];
    }> = [];
    class ReloadAwareCronScheduler {
      private record: (typeof createdSchedulers)[number];
      constructor(deps: { secrets?: string[]; config?: { projects: Array<{ slug: string }> } }) {
        this.record = {
          secrets: [...(deps.secrets ?? [])],
          projectSlugs: (deps.config?.projects ?? []).map((p) => p.slug),
          updatedSecrets: [],
          updatedProjectSlugs: [],
        };
        createdSchedulers.push(this.record);
      }
      start() {}
      async stop() {}
      listJobs() {
        return [];
      }
      updateJobs(jobs: Array<{ id: string }>) {
        return { added: jobs.map((j) => j.id), removed: [], updated: [], unchanged: [] };
      }
      updateSecrets(secrets: string[]) {
        this.record.updatedSecrets.push([...secrets]);
      }
      updateConfig(nextConfig: { projects: Array<{ slug: string }> }) {
        this.record.updatedProjectSlugs.push(nextConfig.projects.map((p) => p.slug));
      }
    }

    const updatedDispatcherSecrets: string[][] = [];
    const updatedDispatcherConfigs: string[][] = [];
    class ReloadAwareDispatcher extends FakeDispatcher {
      updateSecrets(secrets: string[]) {
        updatedDispatcherSecrets.push([...secrets]);
      }
      updateConfig(nextConfig: { projects: Array<{ slug: string }> }) {
        updatedDispatcherConfigs.push(nextConfig.projects.map((p) => p.slug));
      }
    }

    let wsOptions: { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta } | null = null;
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: ReloadAwareDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: ReloadAwareOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: ReloadAwareCronScheduler as unknown as typeof CronScheduler,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta };
          return { port: 47408, url: "http://127.0.0.1:47408", close: async () => {} };
        },
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(wsOptions).not.toBeNull();
      expect(wsOptions!.getMeta().models.hub).toBe("gemini-4-hydrogen-low");
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha"]);
      expect(wsOptions!.getMeta().mcpCount).toBe(0);

      // 1. Corrupt config -> rejected, zero live mutation.
      writeFileSync(join(home, "config.json"), "{ not json");
      const badJson = wsOptions!.reloadConfig();
      expect(badJson.ok).toBe(false);
      expect(wsOptions!.getMeta().models.hub).toBe("gemini-4-hydrogen-low");
      expect(updatedConfigs).toHaveLength(0);

      // 2. Zero projects -> rejected, zero live mutation.
      writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", wsPort: 47408, projects: [] }));
      const noProjects = wsOptions!.reloadConfig();
      expect(noProjects.ok).toBe(false);
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha"]);
      expect(updatedConfigs).toHaveLength(0);

      // 3. Valid reload adding a rotated .env secret, new project, MCP server, and first cron job.
      const rotatedSecret = "ROTATED_ENV_SECRET_42";
      writeFileSync(join(home, ".env"), `API_KEY=${rotatedSecret}\n`);
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          profile: "test",
          wsPort: 47408,
          projects: [
            { slug: "alpha", paths: [repo1] },
            { slug: "beta", paths: [repo2] },
          ],
          models: { hub: "gemini-4-hydrogen-high" },
          mcpServers: [{ name: "docs", type: "http", url: "https://example.com/mcp", roles: ["hub"] }],
          cronJobs: [{ id: "heartbeat", intervalSec: 60, prompt: "ping", project: "beta" }],
        }),
      );
      const ok = wsOptions!.reloadConfig();
      expect(ok).toEqual({
        ok: true,
        reloaded: ["models", "projects", "mcp", "cron", "secrets"],
        mcpCount: 1,
        projectCount: 2,
        cron: { ok: true, count: 1, added: ["heartbeat"], removed: [], updated: [] },
      });
      expect(wsOptions!.getMeta().models.hub).toBe("gemini-4-hydrogen-high");
      expect(wsOptions!.getMeta().mcpCount).toBe(1);
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);
      expect(updatedConfigs).toHaveLength(1);
      expect(updatedConfigs[0]!.config.models.hub).toBe("gemini-4-hydrogen-high");
      expect(updatedConfigs[0]!.mcpCount).toBe(1);
      // Rotated .env secret propagated to orchestrator, dispatcher, and newly created CronScheduler.
      expect(updatedOrchSecrets[0]).toContain(rotatedSecret);
      expect(updatedDispatcherSecrets[0]).toContain(rotatedSecret);
      expect(updatedDispatcherConfigs[0]).toEqual(["alpha", "beta"]);
      expect(createdSchedulers).toHaveLength(1);
      expect(createdSchedulers[0]!.secrets).toContain(rotatedSecret);
      expect(createdSchedulers[0]!.projectSlugs).toEqual(["alpha", "beta"]);
      expect(createdSchedulers[0]!.updatedSecrets[0]).toContain(rotatedSecret);
      expect(createdSchedulers[0]!.updatedProjectSlugs[0]).toEqual(["alpha", "beta"]);

      // 4. setHubModel persists models.hub atomically and updates live meta + orchestrator.
      const setHubModel = capturedOrchestratorDeps!.setHubModel as (modelId: string) => { ok: boolean; error?: string };
      expect(setHubModel("gemini-4-hydrogen-medium")).toEqual({ ok: true });
      expect(loadConfig(home).config.models.hub).toBe("gemini-4-hydrogen-medium");
      expect(wsOptions!.getMeta().models.hub).toBe("gemini-4-hydrogen-medium");
      expect(updatedConfigs).toHaveLength(2);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("unknown projectSlug auto-reloads config when added on disk and fails cleanly without projects[0] fallback when missing", async () => {
    const repo1 = mkdtempSync(join(tmpdir(), "herald-proj-a-"));
    const repo2 = mkdtempSync(join(tmpdir(), "herald-proj-b-"));
    tempDirs.push(repo1, repo2);
    const home = makeHome({
      wsPort: 47409,
      projects: [{ slug: "alpha", paths: [repo1] }],
    });

    const notices: string[] = [];
    const log: string[] = [];
    let capturedPipeline:
      | ((task: { id: string; projectSlug: string; title: string; body: string; workflow: "single-pass"; workspacePath: string | null }, opts: { signal: AbortSignal }) => Promise<{ kind: string; reason?: string }>)
      | null = null;
    class PipelineCaptureDispatcher extends FakeDispatcher {
      constructor(opts: { pipeline: typeof capturedPipeline }) {
        super(opts);
        capturedPipeline = opts.pipeline;
      }
    }
    class NoticeCapturingOrchestrator extends FakeOrchestrator {
      postSystemMessage(text: string) {
        notices.push(text);
      }
    }
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: PipelineCaptureDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: NoticeCapturingOrchestrator as unknown as typeof HubOrchestrator,
        startWsServer: async () => ({ port: 47409, url: "http://127.0.0.1:47409", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")) && capturedPipeline !== null, 5000);
      // 1. Genuinely missing slug must fail cleanly (NOT fall back to alpha).
      const missingRes = await capturedPipeline!(
        {
          id: "t_missing_proj",
          projectSlug: "does-not-exist",
          title: "Missing project",
          body: "b",
          workflow: "single-pass",
          workspacePath: null,
        },
        { signal: new AbortController().signal },
      );
      expect(missingRes.kind).toBe("failed");
      expect(missingRes.reason).toContain('Unknown project slug "does-not-exist"');
      expect(notices.some((n) => n.includes('Unknown project slug "does-not-exist"'))).toBe(true);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("coalesces a burst of 5 rapid reloads into 1 supervisorPool.reset() and 1 config reloaded log while applying live state immediately", async () => {
    const repos = Array.from({ length: 6 }, (_, i) => {
      const dir = mkdtempSync(join(tmpdir(), `herald-burst-r${i}-`));
      tempDirs.push(dir);
      return dir;
    });
    const baseCron = [{ id: "heartbeat", intervalSec: 3600, prompt: "ping" }];
    const home = makeHome({
      wsPort: 47410,
      projects: [{ slug: "p0", paths: [repos[0]!] }],
      cronJobs: baseCron,
    });

    let cronUpdateCalls = 0;
    class SpyCronScheduler extends CronScheduler {
      override updateJobs(jobs: CronSchedulerDeps["jobs"]): ReturnType<CronScheduler["updateJobs"]> {
        cronUpdateCalls += 1;
        return super.updateJobs(jobs);
      }
    }

    SpySupervisorPool.last = null;
    let wsOptions: { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta } | null = null;
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        CronScheduler: SpyCronScheduler as unknown as typeof CronScheduler,
        WarmSupervisorPool: SpySupervisorPool as unknown as typeof WarmSupervisorPool,
        reloadDebounceMs: 80,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta };
          return { port: 47410, url: "http://127.0.0.1:47410", close: async () => {} };
        },
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const pool = SpySupervisorPool.last!;
      expect(pool).not.toBeNull();

      // 1. Unchanged config reload returns ok immediately and skips side-effects / logs.
      const noop = wsOptions!.reloadConfig();
      expect(noop).toEqual({
        ok: true,
        reloaded: ["models", "projects", "mcp", "cron", "secrets"],
        mcpCount: 0,
        projectCount: 1,
        cron: { ok: true, count: 1, added: [], removed: [], updated: [] },
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(pool.resetCalls).toBe(0);
      expect(cronUpdateCalls).toBe(0);
      expect(log.filter((line) => line.includes("config reloaded:"))).toHaveLength(0);

      // 2. Burst of 5 reloads in <50ms: live state updates immediately on every call,
      // while supervisorPool.reset() and the summary log coalesce to a single call.
      const projects: Array<{ slug: string; paths: string[] }> = [{ slug: "p0", paths: [repos[0]!] }];
      const burstStart = Date.now();
      for (let i = 1; i <= 5; i += 1) {
        projects.push({ slug: `p${i}`, paths: [repos[i]!] });
        writeFileSync(
          join(home, "config.json"),
          JSON.stringify({
            profile: "test",
            wsPort: 47410,
            projects,
            cronJobs: baseCron,
          }),
        );
        const res = wsOptions!.reloadConfig();
        expect(res).toEqual({
          ok: true,
          reloaded: ["models", "projects", "mcp", "cron", "secrets"],
          mcpCount: 0,
          projectCount: i + 1,
          cron: { ok: true, count: 1, added: [], removed: [], updated: [] },
        });
        expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(projects.map((p) => p.slug));
      }
      expect(Date.now() - burstStart).toBeLessThan(50);

      // Side-effects have not fired yet during the burst; cron was never re-registered.
      expect(pool.resetCalls).toBe(0);
      expect(cronUpdateCalls).toBe(0);
      expect(log.filter((line) => line.includes("config reloaded:"))).toHaveLength(0);

      // After trailing debounce window, exactly 1 reset and 1 coalesced summary log run.
      await pollUntil(() => log.some((line) => line.includes("config reloaded:")), 2000);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(pool.resetCalls).toBe(1);
      expect(cronUpdateCalls).toBe(0);
      const reloadLogs = log.filter((line) => line.includes("config reloaded:"));
      expect(reloadLogs).toHaveLength(1);
      expect(reloadLogs[0]).toContain("config reloaded: projects=6 mcp=0 cron=1 (coalesced 5 reloads)");

      // 3. Another identical reload after flush stays a no-op.
      const noopAfter = wsOptions!.reloadConfig();
      expect(noopAfter.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(pool.resetCalls).toBe(1);
      expect(log.filter((line) => line.includes("config reloaded:"))).toHaveLength(1);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("invalid config during a reload burst returns { ok: false, error } immediately without corrupting live state", async () => {
    const repo1 = mkdtempSync(join(tmpdir(), "herald-bad-burst-r1-"));
    const repo2 = mkdtempSync(join(tmpdir(), "herald-bad-burst-r2-"));
    tempDirs.push(repo1, repo2);
    const home = makeHome({
      wsPort: 47411,
      projects: [{ slug: "alpha", paths: [repo1] }],
    });

    SpySupervisorPool.last = null;
    let wsOptions: { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta } | null = null;
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        WarmSupervisorPool: SpySupervisorPool as unknown as typeof WarmSupervisorPool,
        reloadDebounceMs: 80,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta };
          return { port: 47411, url: "http://127.0.0.1:47411", close: async () => {} };
        },
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const pool = SpySupervisorPool.last!;

      // Valid reload applies beta immediately and arms trailing debounce.
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          profile: "test",
          wsPort: 47411,
          projects: [
            { slug: "alpha", paths: [repo1] },
            { slug: "beta", paths: [repo2] },
          ],
        }),
      );
      expect(wsOptions!.reloadConfig().ok).toBe(true);
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

      // Mid-burst corrupt JSON -> immediate error, live state preserved.
      writeFileSync(join(home, "config.json"), "{ invalid");
      const badJson = wsOptions!.reloadConfig();
      expect(badJson.ok).toBe(false);
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

      // Mid-burst empty projects -> immediate error, live state preserved.
      writeFileSync(join(home, "config.json"), JSON.stringify({ profile: "test", wsPort: 47411, projects: [] }));
      const emptyProjects = wsOptions!.reloadConfig();
      expect(emptyProjects).toEqual({ ok: false, error: "at least one project is required" });
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

      // Mid-burst invalid cron -> immediate error, live state preserved.
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          profile: "test",
          wsPort: 47411,
          projects: [{ slug: "alpha", paths: [repo1] }],
          cronJobs: [{ id: "broken" }],
        }),
      );
      const badCron = wsOptions!.reloadConfig();
      expect(badCron.ok).toBe(false);
      expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

      // The valid reload still flushes once cleanly after debounce.
      await pollUntil(() => log.some((line) => line.includes("config reloaded:")), 2000);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(pool.resetCalls).toBe(1);
      const reloadLogs = log.filter((line) => line.includes("config reloaded:"));
      expect(reloadLogs).toHaveLength(1);
      expect(reloadLogs[0]).toContain("config reloaded: projects=2 mcp=0 cron=0");

      // Subsequent invalid reload after flush emits no reset and no summary log.
      writeFileSync(join(home, "config.json"), "{ still broken");
      expect(wsOptions!.reloadConfig().ok).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(pool.resetCalls).toBe(1);
      expect(log.filter((line) => line.includes("config reloaded:"))).toHaveLength(1);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("shutdown cancels pending reload debounce timers cleanly without firing late resets or logs", async () => {
    const repo1 = mkdtempSync(join(tmpdir(), "herald-shutdown-r1-"));
    const repo2 = mkdtempSync(join(tmpdir(), "herald-shutdown-r2-"));
    tempDirs.push(repo1, repo2);
    const home = makeHome({
      wsPort: 47412,
      projects: [{ slug: "alpha", paths: [repo1] }],
    });

    SpySupervisorPool.last = null;
    let wsOptions: { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta } | null = null;
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (message) => log.push(message),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: FakeOrchestrator as unknown as typeof HubOrchestrator,
        WarmSupervisorPool: SpySupervisorPool as unknown as typeof WarmSupervisorPool,
        reloadDebounceMs: 80,
        startWsServer: async (opts) => {
          wsOptions = opts as unknown as { reloadConfig: () => ConfigReloadResult; getMeta: () => WsServerMeta };
          return { port: 47412, url: "http://127.0.0.1:47412", close: async () => {} };
        },
      },
    });

    await pollUntil(() => log.some((line) => line.includes("daemon ready")));
    const pool = SpySupervisorPool.last!;

    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        profile: "test",
        wsPort: 47412,
        projects: [
          { slug: "alpha", paths: [repo1] },
          { slug: "beta", paths: [repo2] },
        ],
      }),
    );
    expect(wsOptions!.reloadConfig().ok).toBe(true);
    expect(wsOptions!.getMeta().projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);

    // Shut down immediately while the 80ms debounce timer is pending.
    process.emit("SIGTERM", "SIGTERM");
    await promise;

    // Wait well past the debounce window to confirm the timer was cancelled.
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(pool.closeCalls).toBe(1);
    expect(pool.resetCalls).toBe(0);
    expect(log.filter((line) => line.includes("config reloaded:"))).toHaveLength(0);
  }, 15_000);
});

describe("autonomous coordinator wake (hub.wakeOn) in runDaemon", () => {
  test("wakes coordinator on subscribed failures/blocks/wave_finished, coalesces bursts, ignores cancelled tasks, and enforces loop guard", async () => {
    const home = makeHome({
      wsPort: 47413,
      hub: { wakeOn: ["task_failed", "task_blocked", "wave_finished"] },
    });

    const systemTurns: Array<{ prompt: string; reason?: string }> = [];
    const notices: string[] = [];
    let onHumanInputCb: (() => void) | undefined;
    let dispatcherInstance: { onEvent?: (event: unknown) => void; db: ReturnType<typeof openDatabase> } | null = null;

    class WakeSpyDispatcher {
      approvals = {};
      onEvent?: (event: unknown) => void;
      db: ReturnType<typeof openDatabase>;
      constructor(deps: { db: ReturnType<typeof openDatabase> }) {
        this.db = deps.db;
        dispatcherInstance = this;
      }
      async start() { return []; }
      async stop() {}
      wake(): void {}
    }

    class WakeSpyOrchestrator {
      approvalBroker = { onResolved: undefined as unknown };
      hasPendingSystemTurn = false;
      constructor(deps: { onHumanInput?: () => void }) {
        onHumanInputCb = deps.onHumanInput;
      }
      enqueueSystemTurn(prompt: string, opts?: { reason?: string }) {
        systemTurns.push({ prompt, reason: opts?.reason });
        return { ok: true, queued: systemTurns.length };
      }
      postSystemMessage(text: string) {
        notices.push(text);
      }
      publishMessage() {}
      subscribe(): () => void { return () => {}; }
      async stop() {}
    }

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        KanbanDispatcher: WakeSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: WakeSpyOrchestrator as unknown as typeof HubOrchestrator,
        coordinatorWake: { coalesceMs: 25, cooldownMs: 0, maxConsecutiveWakes: 2 },
        startWsServer: async () => ({ port: 47413, url: "http://127.0.0.1:47413", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const db = dispatcherInstance!.db;

      // 1. Wave with 1 done + 1 failed -> task_failed and wave_finished coalesce into ONE wake.
      const tDone = createTask(db, { title: "Step 1", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_auto" });
      completeTask(db, tDone.id, "ok");
      const tFail = createTask(db, { title: "Step 2", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_auto" });
      failTask(db, tFail.id, "unit tests failed");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tFail.id)!,
        outcome: { kind: "failed", reason: "unit tests failed" },
      });

      await pollUntil(() => systemTurns.length === 1);
      expect(systemTurns[0]!.prompt).toContain("[System event — autonomous coordinator wake");
      expect(systemTurns[0]!.prompt).toContain(tFail.id);
      expect(systemTurns[0]!.prompt).toContain("Wave finished: w_auto (1 done, 1 failed, 0 cancelled, total 2)");

      // 2. Cancelled task NEVER triggers a wake.
      const tCancel = createTask(db, { title: "Cancelled one", body: "", projectSlug: "demo", workflow: "single-pass" });
      const cancelledTask = { ...getTask(db, tCancel.id)!, status: "cancelled" as const };
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: cancelledTask,
        outcome: { kind: "stopped", reason: "cancelled" },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(systemTurns).toHaveLength(1);

      // 3. Worker-triggered `herald task block` (outcome.kind="stopped", reason="blocked", status="blocked") -> wakes (hits cap 2/2).
      const tBlk = createTask(db, { title: "Need product input", body: "", projectSlug: "demo", workflow: "single-pass" });
      blockTask(db, tBlk.id, "Should we enable feature X?", null);
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tBlk.id)!,
        outcome: { kind: "stopped", reason: "blocked" },
      });
      await pollUntil(() => systemTurns.length === 2);
      expect(systemTurns[1]!.prompt).toContain(`Task blocked: ${tBlk.id}`);
      expect(systemTurns[1]!.prompt).toContain("Should we enable feature X?");

      // 4. Third consecutive autonomous wake without human input is suppressed by loop guard.
      const tFail2 = createTask(db, { title: "Capped fail", body: "", projectSlug: "demo", workflow: "single-pass" });
      failTask(db, tFail2.id, "still failing");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tFail2.id)!,
        outcome: { kind: "failed", reason: "still failing" },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(systemTurns).toHaveLength(2);
      expect(notices.some((n) => n.includes("Autonomous coordinator wake paused"))).toBe(true);

      // 5. Human input resets the loop guard, allowing subsequent wakes.
      onHumanInputCb?.();
      const tFail3 = createTask(db, { title: "After human reply", body: "", projectSlug: "demo", workflow: "single-pass" });
      failTask(db, tFail3.id, "new error");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tFail3.id)!,
        outcome: { kind: "failed", reason: "new error" },
      });
      await pollUntil(() => systemTurns.length === 3);
      expect(systemTurns[2]!.prompt).toContain(tFail3.id);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("shutdown cancels buffered autonomous coordinator wakes", async () => {
    const home = makeHome({
      wsPort: 47414,
      hub: { wakeOn: ["task_failed"] },
    });

    const systemTurns: string[] = [];
    let dispatcherInstance: { onEvent?: (event: unknown) => void; db: ReturnType<typeof openDatabase> } | null = null;

    class WakeSpyDispatcher {
      approvals = {};
      onEvent?: (event: unknown) => void;
      db: ReturnType<typeof openDatabase>;
      constructor(deps: { db: ReturnType<typeof openDatabase> }) {
        this.db = deps.db;
        dispatcherInstance = this;
      }
      async start() { return []; }
      async stop() {}
      wake(): void {}
    }

    class WakeSpyOrchestrator {
      approvalBroker = { onResolved: undefined as unknown };
      enqueueSystemTurn(prompt: string) {
        systemTurns.push(prompt);
        return { ok: true, queued: systemTurns.length };
      }
      postSystemMessage() {}
      publishMessage() {}
      subscribe(): () => void { return () => {}; }
      async stop() {}
    }

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        KanbanDispatcher: WakeSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: WakeSpyOrchestrator as unknown as typeof HubOrchestrator,
        coordinatorWake: { coalesceMs: 120, cooldownMs: 0 },
        startWsServer: async () => ({ port: 47414, url: "http://127.0.0.1:47414", close: async () => {} }),
      },
    });

    await pollUntil(() => log.some((line) => line.includes("daemon ready")));
    const db = dispatcherInstance!.db;
    const tFail = createTask(db, { title: "Shutdown fail", body: "", projectSlug: "demo", workflow: "single-pass" });
    failTask(db, tFail.id, "failed right before shutdown");
    dispatcherInstance!.onEvent?.({
      type: "task_finished",
      task: getTask(db, tFail.id)!,
      outcome: { kind: "failed", reason: "failed right before shutdown" },
    });

    // Shut down while coalesce timer is pending -> wake must NOT fire.
    process.emit("SIGTERM", "SIGTERM");
    await promise;
    await new Promise((r) => setTimeout(r, 180));
    expect(systemTurns).toEqual([]);
  }, 15_000);

  test("hub.wakeOn=[] suppresses all autonomous coordinator wakes in runDaemon", async () => {
    const home = makeHome({
      wsPort: 47415,
      hub: { wakeOn: [] },
    });

    const systemTurns: string[] = [];
    let dispatcherInstance: { onEvent?: (event: unknown) => void; db: ReturnType<typeof openDatabase> } | null = null;

    class WakeSpyDispatcher {
      approvals = {};
      onEvent?: (event: unknown) => void;
      db: ReturnType<typeof openDatabase>;
      constructor(deps: { db: ReturnType<typeof openDatabase> }) {
        this.db = deps.db;
        dispatcherInstance = this;
      }
      async start() { return []; }
      async stop() {}
      wake(): void {}
    }

    class WakeSpyOrchestrator {
      approvalBroker = { onResolved: undefined as unknown };
      enqueueSystemTurn(prompt: string) {
        systemTurns.push(prompt);
        return { ok: true, queued: systemTurns.length };
      }
      postSystemMessage() {}
      publishMessage() {}
      subscribe(): () => void { return () => {}; }
      async stop() {}
    }

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        KanbanDispatcher: WakeSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: WakeSpyOrchestrator as unknown as typeof HubOrchestrator,
        coordinatorWake: { coalesceMs: 15, cooldownMs: 0 },
        startWsServer: async () => ({ port: 47415, url: "http://127.0.0.1:47415", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const db = dispatcherInstance!.db;
      const tDone = createTask(db, { title: "Disabled done", body: "", projectSlug: "demo", workflow: "single-pass" });
      completeTask(db, tDone.id, "finished cleanly");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tDone.id)!,
        outcome: { kind: "done", summary: "finished cleanly" },
      });
      const tFail = createTask(db, { title: "Disabled fail", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_off" });
      failTask(db, tFail.id, "boom");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tFail.id)!,
        outcome: { kind: "failed", reason: "boom" },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(systemTurns).toEqual([]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 15_000);

  test("wakes on standalone task_done by default, ignores wave-member task_done until wave_finished, and honors omitting task_done", async () => {
    const home = makeHome({
      wsPort: 47417,
      // Omit `hub` so DEFAULT_HUB_WAKE_ON (includes "task_done" and "wave_finished") is used.
    });

    const systemTurns: Array<{ prompt: string; reason?: string }> = [];
    let dispatcherInstance: { onEvent?: (event: unknown) => void; db: ReturnType<typeof openDatabase> } | null = null;

    class WakeSpyDispatcher {
      approvals = {};
      onEvent?: (event: unknown) => void;
      db: ReturnType<typeof openDatabase>;
      constructor(deps: { db: ReturnType<typeof openDatabase> }) {
        this.db = deps.db;
        dispatcherInstance = this;
      }
      async start() { return []; }
      async stop() {}
      wake(): void {}
    }

    class WakeSpyOrchestrator {
      approvalBroker = { onResolved: undefined as unknown };
      hasPendingSystemTurn = false;
      enqueueSystemTurn(prompt: string, opts?: { reason?: string }) {
        systemTurns.push({ prompt, reason: opts?.reason });
        return { ok: true, queued: systemTurns.length };
      }
      postSystemMessage() {}
      publishMessage() {}
      subscribe(): () => void { return () => {}; }
      async stop() {}
    }

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        KanbanDispatcher: WakeSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: WakeSpyOrchestrator as unknown as typeof HubOrchestrator,
        coordinatorWake: { coalesceMs: 20, cooldownMs: 0, maxConsecutiveWakes: 3 },
        startWsServer: async () => ({ port: 47417, url: "http://127.0.0.1:47417", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const db = dispatcherInstance!.db;

      // a) Standalone `done` task (waveId === null) triggers wakeOn:task_done.
      const tSolo = createTask(db, {
        title: "Ship task_done wake",
        body: "",
        projectSlug: "demo",
        workflow: "single-pass",
        branchName: "feat/wake-done",
      });
      completeTask(db, tSolo.id, "Merged cleanly onto main");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tSolo.id)!,
        outcome: { kind: "done", summary: "Merged cleanly onto main" },
      });

      await pollUntil(() => systemTurns.length === 1);
      expect(systemTurns[0]!.reason).toBe("wakeOn:task_done");
      expect(systemTurns[0]!.prompt).toContain(`Task done: ${tSolo.id}`);
      expect(systemTurns[0]!.prompt).toContain("demo, branch feat/wake-done");
      expect(systemTurns[0]!.prompt).toContain("Merged cleanly onto main");

      // b) Wave-member `done` task (waveId: "w_1") does NOT fire task_done mid-wave;
      //    only wave_finished fires once the entire wave completes.
      const tWave1 = createTask(db, { title: "Wave step 1", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_1" });
      const tWave2 = createTask(db, { title: "Wave step 2", body: "", projectSlug: "demo", workflow: "single-pass", waveId: "w_1" });
      completeTask(db, tWave1.id, "step 1 done");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tWave1.id)!,
        outcome: { kind: "done", summary: "step 1 done" },
      });

      await new Promise((r) => setTimeout(r, 60));
      expect(systemTurns).toHaveLength(1);

      completeTask(db, tWave2.id, "step 2 done");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db, tWave2.id)!,
        outcome: { kind: "done", summary: "step 2 done" },
      });

      await pollUntil(() => systemTurns.length === 2);
      expect(systemTurns[1]!.reason).toBe("wakeOn:wave_finished");
      expect(systemTurns[1]!.prompt).toContain("Wave finished: w_1 (2 done, 0 failed, 0 cancelled, total 2)");
      expect(systemTurns[1]!.prompt).not.toContain(`Task done: ${tWave2.id}`);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }

    // c) Omitting "task_done" from hub.wakeOn suppresses standalone task_done wakes.
    const homeWithoutDone = makeHome({
      wsPort: 47418,
      hub: { wakeOn: ["task_failed", "wave_finished"] },
    });
    const suppressedTurns: Array<{ prompt: string; reason?: string }> = [];
    dispatcherInstance = null;

    class WakeSpyOrchestrator2 {
      approvalBroker = { onResolved: undefined as unknown };
      hasPendingSystemTurn = false;
      enqueueSystemTurn(prompt: string, opts?: { reason?: string }) {
        suppressedTurns.push({ prompt, reason: opts?.reason });
        return { ok: true, queued: suppressedTurns.length };
      }
      postSystemMessage() {}
      publishMessage() {}
      subscribe(): () => void { return () => {}; }
      async stop() {}
    }

    const log2: string[] = [];
    const promise2 = runDaemon({
      homeDir: homeWithoutDone,
      deps: {
        log: (m) => log2.push(m),
        KanbanDispatcher: WakeSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: WakeSpyOrchestrator2 as unknown as typeof HubOrchestrator,
        coordinatorWake: { coalesceMs: 15, cooldownMs: 0 },
        startWsServer: async () => ({ port: 47418, url: "http://127.0.0.1:47418", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log2.some((line) => line.includes("daemon ready")));
      const db2 = dispatcherInstance!.db;
      const tSkipped = createTask(db2, { title: "Omitted task_done", body: "", projectSlug: "demo", workflow: "single-pass" });
      completeTask(db2, tSkipped.id, "done quietly");
      dispatcherInstance!.onEvent?.({
        type: "task_finished",
        task: getTask(db2, tSkipped.id)!,
        outcome: { kind: "done", summary: "done quietly" },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(suppressedTurns).toEqual([]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise2;
    }
  }, 15_000);
});

describe("single-pass auto-integrator wiring in runDaemon", () => {
  test("lazily spawns integrator runner with HERALD_ROLE=integrator on merge conflict and cleans it up", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-integrator-repo-"));
    tempDirs.push(repo);
    const runGitSync = (cwd: string, args: string[]) => {
      const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
      }
    };
    runGitSync(repo, ["init", "--initial-branch=main"]);
    runGitSync(repo, ["config", "user.name", "Hub Tests"]);
    runGitSync(repo, ["config", "user.email", "hub-test@example.invalid"]);
    writeFileSync(join(repo, "shared.txt"), "initial\n");
    runGitSync(repo, ["add", "shared.txt"]);
    runGitSync(repo, ["commit", "-m", "chore: seed"]);

    const home = makeHome({
      wsPort: 47416,
      execution: { mode: "single-pass", maxJudgeRounds: 2, finalizerCommand: "" },
      projects: [{ slug: "demo", paths: [repo], defaultBranch: "main" }],
    });

    const createdRunners: Array<{ options: AgyAcpRunnerOptions; closed: boolean }> = [];
    let dispatcherInst: {
      deps: { db: ReturnType<typeof openDatabase>; pipeline: (t: TaskRecord, o: { signal: AbortSignal }) => Promise<unknown> };
      approvals: unknown;
      recordActivity: (a: unknown) => void;
    } | null = null;

    class IntegratorSpyDispatcher {
      approvals = {};
      onEvent?: (event: unknown) => void;
      constructor(readonly deps: { db: ReturnType<typeof openDatabase>; pipeline: (t: TaskRecord, o: { signal: AbortSignal }) => Promise<unknown> }) {
        dispatcherInst = this;
      }
      recordActivity(_a: unknown): void {}
      async start() { return []; }
      async stop() {}
      wake(): void {}
    }

    class IntegratorTestRunner {
      readonly options: AgyAcpRunnerOptions;
      private cwd = "";
      private record: { options: AgyAcpRunnerOptions; closed: boolean };
      constructor(options: AgyAcpRunnerOptions) {
        this.options = options;
        this.record = { options, closed: false };
        createdRunners.push(this.record);
      }
      setWorkspaceRoot(root: string): void {
        this.cwd = root;
      }
      async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
        this.cwd = opts.cwd;
        return {
          sessionId: `s_${this.options.name ?? "x"}`,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        };
      }
      async loadSession(sessionId: string, cwd: string): Promise<StartSessionResult> {
        this.cwd = cwd;
        return {
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        };
      }
      async sendPrompt(sessionId: string): Promise<AcpTurnResult> {
        if (this.options.name === "worker") {
          writeFileSync(join(this.cwd, "shared.txt"), "worker-change\n");
          runGitSync(this.cwd, ["add", "shared.txt"]);
          runGitSync(this.cwd, ["commit", "-m", "feat: worker change"]);
          writeFileSync(join(repo, "shared.txt"), "main-change\n");
          runGitSync(repo, ["add", "shared.txt"]);
          runGitSync(repo, ["commit", "-m", "feat: main change"]);
          return { sessionId, stopReason: "end_turn", text: "Worker committed change.", cancelled: false };
        }
        if (this.options.name === "integrator") {
          writeFileSync(join(this.cwd, "shared.txt"), "main-change\nworker-change\n");
          runGitSync(this.cwd, ["add", "shared.txt"]);
          runGitSync(this.cwd, ["commit", "--no-edit"]);
          return { sessionId, stopReason: "end_turn", text: "Resolved conflict cleanly.", cancelled: false };
        }
        return { sessionId, stopReason: "end_turn", text: "ok", cancelled: false };
      }
      async cancel(): Promise<void> {}
      async closeSession(): Promise<void> {}
      async close(): Promise<void> {
        this.record.closed = true;
      }
    }

    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        AgyAcpRunner: IntegratorTestRunner as unknown as typeof AgyAcpRunner,
        KanbanDispatcher: IntegratorSpyDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47416, url: "http://127.0.0.1:47416", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      const db = dispatcherInst!.deps.db;
      const task = createTask(db, {
        title: "Resolve conflict via daemon",
        body: "Verify integrator role marker.",
        projectSlug: "demo",
        workflow: "single-pass",
      });
      const outcome = await dispatcherInst!.deps.pipeline(task, { signal: new AbortController().signal });
      expect((outcome as { kind: string }).kind).toBe("done");

      const integratorEntry = createdRunners.find((r) => r.options.name === "integrator");
      expect(integratorEntry).toBeDefined();
      expect(integratorEntry!.options.env?.HERALD_ROLE).toBe("integrator");
      expect(integratorEntry!.options.env?.HERALD_PROJECT).toBe("demo");
      expect(integratorEntry!.closed).toBe(true);

      expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("main-change\nworker-change\n");
      expect(existsSync(join(repo, ".worktrees", task.id))).toBe(false);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  }, 20_000);

  test("startup consumes upgrade-pending.json once and broadcasts confirmation (or version mismatch warning) to Telegram and TUI", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-upgrade-repo-"));
    tempDirs.push(repo);
    const home = makeHome({
      profile: "receipt-test",
      wsPort: 47417,
      projects: [{ slug: "demo", paths: [repo] }],
      skills: { enabled: false },
    });
    writeUpgradePendingReceipt(home, {
      fromVersion: "0.19.0",
      toVersion: "0.20.0",
      requestedAt: "2027-01-02T12:00:00.000Z",
    });

    const posted: string[] = [];
    class NoticeOrchestrator extends CapturingOrchestrator {
      postSystemMessage(text: string): void {
        posted.push(text);
      }
    }

    const log: string[] = [];
    const runMatch = runDaemon({
      homeDir: home,
      deps: {
        version: "0.20.0",
        log: (m) => log.push(m),
        HubOrchestrator: NoticeOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47417, url: "http://127.0.0.1:47417", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(existsSync(upgradePendingPath(home))).toBe(false);
      expect(posted).toContain("✅ Herald updated: v0.19.0 -> v0.20.0 (daemon restarted and ready)");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await runMatch;
    }

    // Mismatched running version posts a clear warning and still deletes the receipt.
    posted.length = 0;
    log.length = 0;
    writeUpgradePendingReceipt(home, {
      fromVersion: "0.19.0",
      toVersion: "0.21.0",
      requestedAt: "2027-01-02T12:05:00.000Z",
    });
    const runMismatch = runDaemon({
      homeDir: home,
      deps: {
        version: "0.20.0",
        log: (m) => log.push(m),
        HubOrchestrator: NoticeOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47418, url: "http://127.0.0.1:47418", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(existsSync(upgradePendingPath(home))).toBe(false);
      expect(posted.some((m) => m.includes("⚠️") && m.includes("v0.20.0") && m.includes("v0.21.0"))).toBe(true);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await runMismatch;
    }
  });

  test("wires WarmSupervisorPool into HubOrchestrator with hub context, redaction, truncation, and session reset cleanup", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-hub-sup-"));
    tempDirs.push(repo);
    const home = makeHome({
      profile: "hub-sup-test",
      wsPort: 47419,
      projects: [{ slug: "demo", paths: [repo] }],
      skills: { enabled: false },
      guardrails: {
        mode: "auto",
        supervisor: { model: "gemini-4-flash", timeoutSec: 17 },
      },
    });
    const secretVal = "super-secret-hub-sup-token-42";
    writeFileSync(join(home, ".env"), `CUSTOM_API_KEY=${secretVal}\n`, { mode: 0o600 });

    const evalCalls: Array<Parameters<WarmSupervisorPool["evaluate"]>[0]> = [];
    const clearedSessions: string[] = [];
    class HubSpySupervisorPool extends WarmSupervisorPool {
      override evaluate(
        input: Parameters<WarmSupervisorPool["evaluate"]>[0],
      ): ReturnType<WarmSupervisorPool["evaluate"]> {
        evalCalls.push(input);
        return Promise.resolve({ decision: "allow", reason: "Safe read-only command" });
      }
      override clearSession(sessionId: string): void {
        clearedSessions.push(sessionId);
        super.clearSession(sessionId);
      }
    }

    capturedOrchestratorDeps = null;
    const log: string[] = [];
    const promise = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        KanbanDispatcher: FakeDispatcher as unknown as typeof KanbanDispatcher,
        HubOrchestrator: CapturingOrchestrator as unknown as typeof HubOrchestrator,
        WarmSupervisorPool: HubSpySupervisorPool as unknown as typeof WarmSupervisorPool,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47419, url: "http://127.0.0.1:47419", close: async () => {} }),
      },
    });

    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(capturedOrchestratorDeps).not.toBeNull();
      const supervisorFn = capturedOrchestratorDeps!.supervisor as
        | ((
            req: {
              sessionId: string;
              title: string;
              kind: "tool" | "question";
              reason: string;
              preview: string;
            },
            ctx: { turnText: string; sessionId: string },
            signal: AbortSignal,
          ) => Promise<{ decision: string; reason: string }>)
        | undefined;
      const onSessionReset = capturedOrchestratorDeps!.onSessionReset as ((sid: string) => void) | undefined;
      expect(typeof supervisorFn).toBe("function");
      expect(typeof onSessionReset).toBe("function");

      const controller = new AbortController();
      const hugeTurn = `Inspect service logs with ${secretVal}\n${"A".repeat(2500)}`;
      const verdict = await supervisorFn!(
        {
          sessionId: "hub-sess-99",
          title: "run_shell_command",
          kind: "tool",
          reason: "External network request (curl) requires supervisor review",
          preview: "curl -s https://status.example.com",
        },
        { turnText: hugeTurn, sessionId: "hub-sess-99" },
        controller.signal,
      );
      expect(verdict).toEqual({ decision: "allow", reason: "Safe read-only command" });
      expect(evalCalls).toHaveLength(1);
      const call = evalCalls[0]!;
      expect(call.model).toBe("gemini-4-flash");
      expect(call.timeoutMs).toBe(17_000);
      expect(call.signal).toBe(controller.signal);
      expect(call.request.taskId).toBe("hub");
      expect(call.request.projectSlug).toBe("hub");
      expect(call.request.sessionId).toBe("hub-sess-99");
      expect(call.request.toolTitle).toBe("run_shell_command");
      expect(call.request.toolKind).toBe("tool");
      expect(call.request.reason).toBe("External network request (curl) requires supervisor review");
      expect(call.request.preview).toBe("curl -s https://status.example.com");
      expect(call.request.taskTitle).toContain("[REDACTED]");
      expect(call.request.taskTitle).not.toContain(secretVal);
      expect(call.request.taskTitle.length).toBeLessThanOrEqual(160);
      expect(call.request.taskBody).toContain("[REDACTED]");
      expect(call.request.taskBody).not.toContain(secretVal);
      expect(call.request.taskBody.length).toBeLessThanOrEqual(2000);

      onSessionReset!("hub-sess-99");
      expect(clearedSessions).toEqual(["hub-sess-99"]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await promise;
    }
  });

  test("battery-aware SleepInhibitor posts a single warning notice when battery hits lowBatterySleepPct", async () => {
    const repo = mkdtempSync(join(tmpdir(), "herald-daemon-batt-repo-"));
    tempDirs.push(repo);
    const home = makeHome({
      profile: "battery-test",
      wsPort: 47420,
      projects: [{ slug: "demo", paths: [repo] }],
      runtime: { preventSleep: "always", lowBatterySleepPct: 15 },
      skills: { enabled: false },
    });

    const posted: string[] = [];
    class NoticeOrchestrator extends CapturingOrchestrator {
      postSystemMessage(text: string): void {
        posted.push(text);
      }
    }

    let battery: { onBattery: boolean; percent: number } = { onBattery: true, percent: 50 };
    const log: string[] = [];
    const run = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        HubOrchestrator: NoticeOrchestrator as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47420, url: "http://127.0.0.1:47420", close: async () => {} }),
        readBatteryStatus: () => battery,
        batteryPollIntervalMs: 15,
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(posted).toEqual([]);

      // Drop battery to floor -> single notice posted
      battery = { onBattery: true, percent: 14 };
      await pollUntil(() => posted.some((m) => m.includes("Battery at 14%")));
      await Bun.sleep(45);
      const batteryNotices = posted.filter((m) => m.includes("paused preventSleep"));
      expect(batteryNotices).toEqual([
        "🔋 Battery at 14% — paused preventSleep so the Mac can sleep safely",
      ]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await run;
    }
  });

  test("runDaemon wires runRetro and lightweight runDoctor into HubOrchestrator with secret redaction", async () => {
    const home = makeHome({ wsPort: 47421 });
    const secretVal = "daemon_retro_doctor_secret_9988";
    writeFileSync(join(home, ".env"), `API_KEY=${secretVal}\n`, { mode: 0o600 });
    const captured: { deps?: ConstructorParameters<typeof HubOrchestrator>[0] } = {};
    class CaptureRetroDoctorOrch extends FakeOrchestrator {
      constructor(deps: ConstructorParameters<typeof HubOrchestrator>[0]) {
        super(deps);
        captured.deps = deps;
      }
    }
    const log: string[] = [];
    const run = runDaemon({
      homeDir: home,
      deps: {
        log: (m) => log.push(m),
        HubOrchestrator: CaptureRetroDoctorOrch as unknown as typeof HubOrchestrator,
        CuratorScheduler: TracingCuratorScheduler as unknown as typeof CuratorScheduler,
        startWsServer: async () => ({ port: 47421, url: "http://127.0.0.1:47421", close: async () => {} }),
      },
    });
    try {
      await pollUntil(() => log.some((line) => line.includes("daemon ready")));
      expect(captured.deps?.runRetro).toBeDefined();
      expect(captured.deps?.runDoctor).toBeDefined();

      const retroText = await captured.deps!.runRetro!(7);
      expect(retroText).toContain("Herald retro (last 7d)");
      expect(retroText).not.toContain(secretVal);

      const doctorText = await captured.deps!.runDoctor!();
      expect(doctorText).toContain("Herald doctor");
      expect(doctorText).toContain("Skipped");
      expect(doctorText).not.toContain(secretVal);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await run;
    }
  });
});
