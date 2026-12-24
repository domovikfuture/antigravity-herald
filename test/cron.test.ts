// Tests for the cron scheduler (`src/cron/scheduler.ts`).
//
// Coverage (offline, no real `agy` process):
// - monitorCommand diff-gate: changed -> unchanged (ZERO runner calls) -> changed with diff prompt
// - isolated prompt runs: ephemeral session, hub_state untouched, auto-denied permissions
// - failure paths: monitor command failure, ACP run failure with retry, quota exhaustion
// - secret redaction across prompts, chat messages, and persisted cron_state rows
// - persistence across scheduler restarts, concurrency guard, stop() abort semantics
// - start()/stop() scheduling: named croner jobs, next_run_at persistence, timezones
// - constructor validation (CronConfigError) and the default `/bin/sh -c` command runner

import { afterEach, describe, expect, test } from "bun:test";
import * as os from "node:os";
import type { Database } from "bun:sqlite";
import { Cron, scheduledJobs } from "croner";
import { openDatabase, getHubState, setHubState } from "../src/db";
import { appConfigSchema, type AppConfig } from "../src/config";
import {
  AcpQuotaError,
  AcpTurnError,
  type AcpPermissionRequest,
  type AcpTurnResult,
  type AgentRunner,
  type SendPromptOptions,
  type StartSessionOptions,
  type StartSessionResult,
} from "../src/acp/runner";
import { listMessagesSince, type StoredMessage } from "../src/kanban/state";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { MEDIA_PROTOCOL_LINE } from "../src/hub/prompt";
import {
  buildChatHeader,
  buildMonitorPrompt,
  computeLineDiff,
  CronConfigError,
  CronScheduler,
  DEFAULT_CRON_SYSTEM_PROMPT_APPEND,
  defaultRunCommand,
  readCronState,
  type CronChatSink,
  type CronCommandOptions,
  type CronCommandResult,
  type CronJobDefinition,
  type CronSchedulerDeps,
} from "../src/cron/scheduler";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Offline fixtures
// ---------------------------------------------------------------------------

/** Mutable unix-seconds clock so tests fully control `deps.now()`. */
function makeClock(start = 1000): { now: () => number; advance: (sec: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (sec: number) => {
      current += sec;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `fn()` until true or the deadline passes. */
async function pollUntil(fn: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(intervalMs);
  }
  throw new Error("pollUntil: condition not met in time");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeConfig(): AppConfig {
  return appConfigSchema.parse({
    profile: "tests",
    projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
  });
}

// ----- Scripted in-memory FakeRunner (offline AgentRunner) -----

interface TurnScript {
  text?: string;
  deltas?: string[];
  permission?: { title: string; preview: string; kind?: "tool" | "question" };
  /** Resolves only when opts.signal aborts, then rejects as cancelled. */
  hang?: boolean;
  throw?: Error;
  /** The turn only settles once this promise resolves. */
  wait?: Promise<unknown>;
}

function startResult(sessionId: string): StartSessionResult {
  return { sessionId, agentCapabilities: {}, loadSessionSupported: true, systemPromptAppendSupported: true };
}

function turnResult(sessionId: string, text: string): AcpTurnResult {
  return { sessionId, stopReason: "end_turn", text, cancelled: false };
}

function hangUntilAborted(opts?: SendPromptOptions): Promise<AcpTurnResult> {
  return new Promise((_resolve, reject) => {
    const rejectCancelled = () => reject(new AcpTurnError("Turn cancelled by abort", { cancelled: true }));
    const signal = opts?.signal;
    if (!signal || signal.aborted) {
      rejectCancelled();
      return;
    }
    signal.addEventListener("abort", rejectCancelled, { once: true });
  });
}

class FakeRunner implements AgentRunner {
  readonly startCalls: StartSessionOptions[] = [];
  readonly loadCalls: { sessionId: string; cwd: string; opts?: { systemPromptAppend?: string } }[] = [];
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly decisions: ("allow" | "deny")[] = [];
  readonly cancelCalls: string[] = [];
  readonly closedSessions: string[] = [];
  readonly closeCalls: number[] = [];
  private callIndex = 0;
  private sessionCount = 0;

  constructor(private readonly scripts: TurnScript[]) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    return startResult(`s_${this.sessionCount++}`);
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    opts?: { systemPromptAppend?: string },
  ): Promise<StartSessionResult> {
    this.loadCalls.push({ sessionId, cwd, opts });
    return startResult(sessionId);
  }

  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    const script: TurnScript = this.scripts[this.callIndex++] ?? {};
    if (script.permission !== undefined) {
      const handler = opts?.onPermissionRequest;
      if (!handler) throw new AcpTurnError("FakeRunner: no permission handler registered");
      const request: AcpPermissionRequest = {
        sessionId,
        requestId: this.callIndex,
        toolCallId: `tool_${this.callIndex}`,
        kind: script.permission.kind ?? "tool",
        title: script.permission.title,
        preview: script.permission.preview,
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        reason: "requires approval",
        signal: new AbortController().signal,
      };
      this.decisions.push(await handler(request));
    }
    if (script.deltas) {
      for (const delta of script.deltas) {
        opts?.onEvent?.({ type: "text_delta", sessionId, text: delta });
      }
    }
    if (script.wait !== undefined) await script.wait;
    if (script.hang) return hangUntilAborted(opts);
    if (script.throw) throw script.throw;
    return turnResult(sessionId, script.text ?? "ok");
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async close(): Promise<void> {
    this.closeCalls.push(1);
  }
}

// ----- Scripted monitor command -----

type CommandScript = CronCommandResult | Error;

function commandResult(stdout: string, extra: Partial<CronCommandResult> = {}): CronCommandResult {
  return { stdout, stderr: "", exitCode: 0, timedOut: false, ...extra };
}

function scriptedCommand(steps: CommandScript[]): {
  run: (command: string, opts: CronCommandOptions) => Promise<CronCommandResult>;
  calls: () => number;
} {
  let index = 0;
  let calls = 0;
  const run = async (): Promise<CronCommandResult> => {
    calls += 1;
    const step: CommandScript | undefined = steps[Math.min(index, steps.length - 1)];
    index += 1;
    if (step instanceof Error) throw step;
    return step ?? commandResult("");
  };
  return { run, calls: () => calls };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface SchedulerHarness {
  db: Database;
  runner: FakeRunner;
  factoryCalls: () => number;
  scheduler: CronScheduler;
  chatTexts: () => string[];
}

const activeDbs: Database[] = [];
const activeStops: Array<() => Promise<void>> = [];

function makeScheduler(opts: {
  jobs: CronJobDefinition[];
  scripts?: TurnScript[];
  now?: () => number;
  runCommand?: (command: string, opts: CronCommandOptions) => Promise<CronCommandResult>;
  secrets?: string[];
  cwd?: string;
  chat?: CronChatSink;
  /** Static suffix or per-session provider (Task 14 part A). */
  systemPromptAppend?: string | (() => string);
  /** Reuse an existing database (e.g. shared with a real HubOrchestrator). */
  db?: Database;
  /** Lifecycle hook for the `cron_fired` event (chat-ops spec §6). */
  onJobFired?: CronSchedulerDeps["onJobFired"];
  /** Hub home + config for the project facts appendix of prompt jobs (memory-facts II spec §4.2). */
  homeDir?: string;
  config?: AppConfig;
}): SchedulerHarness {
  const db = opts.db ?? openDatabase(":memory:");
  if (opts.db === undefined) activeDbs.push(db);
  const runner = new FakeRunner(opts.scripts ?? []);
  let factoryCalls = 0;
  const chatLog: string[] = [];
  const scheduler = new CronScheduler({
    db,
    jobs: opts.jobs,
    runnerFactory: () => {
      factoryCalls += 1;
      return runner;
    },
    chat: opts.chat ?? { postSystemMessage: (text) => void chatLog.push(text) },
    secrets: opts.secrets,
    cwd: opts.cwd ?? "/tmp/herald-cron-tests",
    now: opts.now,
    runCommand: opts.runCommand,
    systemPromptAppend: opts.systemPromptAppend,
    ...(opts.onJobFired === undefined ? {} : { onJobFired: opts.onJobFired }),
    ...(opts.homeDir === undefined ? {} : { homeDir: opts.homeDir }),
    ...(opts.config === undefined ? {} : { config: opts.config }),
  });
  activeStops.push(() => scheduler.stop());
  return {
    db,
    runner,
    factoryCalls: () => factoryCalls,
    scheduler,
    chatTexts: () => chatLog,
  };
}

afterEach(async () => {
  for (const stop of activeStops.splice(0)) {
    await stop();
  }
  for (const db of activeDbs.splice(0)) {
    db.close();
  }
});

const CRON_CWD = "/tmp/herald-cron-tests";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("cron helpers", () => {
  test("computeLineDiff returns added/removed lines deterministically", () => {
    const diff = computeLineDiff("line1\nline2", "line1\nline3");
    expect(diff.added).toEqual(["line3"]);
    expect(diff.removed).toEqual(["line2"]);
    // Identical input -> empty diff.
    expect(computeLineDiff("a\nb", "a\nb")).toEqual({ added: [], removed: [] });
    // Repeated lines are counted (multiset difference).
    const multi = computeLineDiff("x\nx\ny", "x\ny");
    expect(multi.removed).toEqual(["x"]);
    expect(multi.added).toEqual([]);
  });

  test("computeLineDiff caps output per side", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `n${i}`).join("\n");
    const diff = computeLineDiff("", big);
    expect(diff.added.length).toBe(2000);
  });

  test("buildChatHeader formats the chat notice header", () => {
    expect(buildChatHeader("watch")).toBe("⏰ cron watch");
  });

  test("buildMonitorPrompt: custom prompt first, diff context, truncation marker", () => {
    const job: CronJobDefinition = {
      id: "watch",
      intervalSec: 60,
      monitorCommand: "./check.sh",
      prompt: "Summarize the change.",
    };
    const prompt = buildMonitorPrompt(job, "old1\nold2", "old1\nnew2", 10_000);
    expect(prompt.startsWith("Summarize the change.")).toBe(true);
    expect(prompt).toContain("- old2");
    expect(prompt).toContain("+ new2");
    expect(prompt).toContain("old1");
  });

  test("buildMonitorPrompt: default instruction when job.prompt is absent", () => {
    const job: CronJobDefinition = { id: "watch", intervalSec: 60, monitorCommand: "./check.sh" };
    const prompt = buildMonitorPrompt(job, null, "hello", 10_000);
    expect(prompt).toContain("The monitor command `./check.sh` produced new output");
    expect(prompt).toContain("## New output");
    expect(prompt).toContain("hello");
    expect(prompt).not.toContain("## Diff");
  });

  test("buildMonitorPrompt truncates oversized sections with an explicit marker", () => {
    const job: CronJobDefinition = { id: "watch", intervalSec: 60, monitorCommand: "cmd" };
    const bigOutput = "x".repeat(500);
    const prompt = buildMonitorPrompt(job, null, bigOutput, 100);
    expect(prompt).toContain("… [truncated 400 chars]");
  });

  test("buildMonitorPrompt ends with the MEDIA: protocol paragraph (spec §3.7)", () => {
    const job: CronJobDefinition = { id: "watch", intervalSec: 60, monitorCommand: "./check.sh" };
    const prompt = buildMonitorPrompt(job, null, "hello", 10_000);
    expect(prompt).toContain(MEDIA_PROTOCOL_LINE);
    // Its own closing paragraph, after the last context section.
    expect(prompt.endsWith(`## New output\nhello\n\n${MEDIA_PROTOCOL_LINE}`)).toBe(true);
    expect(MEDIA_PROTOCOL_LINE).toContain("MEDIA:/absolute/path");
    expect(MEDIA_PROTOCOL_LINE).toContain("Never send files that contain secrets.");
  });
});

// ---------------------------------------------------------------------------
// Core tick semantics
// ---------------------------------------------------------------------------

describe("cron scheduler", () => {
  test("Plan Step 1: monitor job changed -> unchanged (zero runs) -> changed with diff prompt", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("line1\nline2"), commandResult("line1\nline2"), commandResult("line1\nline3")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "./probe", prompt: "Summarize the change for the team." }],
      scripts: [{ text: "line2 was replaced by line3" }],
      now: clock.now,
      runCommand: cmd.run,
    });

    const r1 = await h.scheduler.tickJob("watch");
    expect(r1.status).toBe("changed");
    expect(r1.ranAcp).toBe(true);
    expect(r1.lastRunAt).toBe(1000);
    expect(r1.nextRunAt).toBe(1060); // intervalSec 60 from nowSec 1000
    expect(r1.summary).toBe("line2 was replaced by line3");
    const state1 = readCronState(h.db, "watch");
    expect(state1?.lastOutput).toBe("line1\nline2");
    expect(state1?.lastStatus).toBe("changed");
    expect(state1?.lastError).toBeNull();
    expect(h.factoryCalls()).toBe(1);
    expect(h.chatTexts()).toHaveLength(1);
    expect(h.chatTexts()[0]).toContain("⏰ cron watch");
    expect(h.chatTexts()[0]).toContain("line2 was replaced by line3");

    clock.advance(60);
    const factoriesBefore = h.factoryCalls();
    const startCallsBefore = h.runner.startCalls.length;
    const r2 = await h.scheduler.tickJob("watch");
    expect(r2.status).toBe("unchanged");
    expect(r2.ranAcp).toBe(false);
    expect(r2.lastRunAt).toBe(1060);
    expect(h.factoryCalls()).toBe(factoriesBefore); // zero new runner calls
    expect(h.runner.startCalls.length).toBe(startCallsBefore);
    expect(h.runner.prompts.length).toBe(startCallsBefore);
    expect(h.chatTexts()).toHaveLength(1); // no new chat message
    const state2 = readCronState(h.db, "watch");
    expect(state2?.lastRunAt).toBe(1060); // advanced
    expect(state2?.lastStatus).toBe("unchanged");
    expect(state2?.lastError).toBeNull();
    expect(state2?.lastOutput).toBe("line1\nline2"); // preserved

    clock.advance(60);
    const r3 = await h.scheduler.tickJob("watch");
    expect(r3.status).toBe("changed");
    expect(h.factoryCalls()).toBe(2);
    const prompt = h.runner.prompts[1]?.prompt ?? "";
    expect(prompt).toContain("Summarize the change for the team.");
    expect(prompt).toContain("- line2");
    expect(prompt).toContain("+ line3");
    expect(h.chatTexts()).toHaveLength(2);
    expect(h.chatTexts()[1]).toContain("⏰ cron watch");
  });

  test("Review Focus #5: unchanged stdout means runnerFactory is called 0 times in that tick", async () => {
    const clock = makeClock(500);
    const cmd = scriptedCommand([commandResult("stable"), commandResult("stable")]);
    const h = makeScheduler({
      jobs: [{ id: "gate", intervalSec: 30, monitorCommand: "gate-cmd" }],
      scripts: [{ text: "first verdict" }],
      now: clock.now,
      runCommand: cmd.run,
    });

    await h.scheduler.tickJob("gate");
    expect(h.factoryCalls()).toBe(1);
    clock.advance(30);
    const before = h.factoryCalls();
    const startCalls = h.runner.startCalls.length;
    const r = await h.scheduler.tickJob("gate");
    expect(r.status).toBe("unchanged");
    expect(h.factoryCalls()).toBe(before); // still 1
    expect(h.runner.startCalls.length).toBe(startCalls);
    expect(cmd.calls()).toBe(2); // monitor command DID run again
  });

  test("prompt job runs isolated ephemeral session; hub_state and hub runner untouched", async () => {
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    setHubState(db, "active_acp_session_id", "sentinel-session-42");
    let hubRunnerCalls = 0;
    const orch = new HubOrchestrator({
      db,
      config: makeConfig(),
      secrets: [],
      runnerFactory: () => {
        hubRunnerCalls += 1;
        throw new Error("hub runner must not be used");
      },
      cwd: CRON_CWD,
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 200 },
    });
    const clock = makeClock(2000);
    const h = makeScheduler({
      db, // same db as the orchestrator
      jobs: [{ id: "brief", cron: "0 9 * * *", prompt: "Morning briefing" }],
      scripts: [{ text: "Good morning: 3 tasks ready" }],
      now: clock.now,
      cwd: CRON_CWD,
      chat: orch,
    });

    const r = await h.scheduler.tickJob("brief");
    expect(r.status).toBe("ok");
    expect(r.ranAcp).toBe(true);
    expect(getHubState(db, "active_acp_session_id")).toBe("sentinel-session-42"); // unchanged
    expect(hubRunnerCalls).toBe(0);
    expect(h.runner.loadCalls).toHaveLength(0); // NEVER loadSession
    expect(h.runner.startCalls).toHaveLength(1);
    expect(h.runner.startCalls[0]?.cwd).toBe(CRON_CWD);
    expect(h.runner.startCalls[0]?.systemPromptAppend).toContain("unattended scheduled job");
    // The job prompt plus the MEDIA: protocol appendix (spec §3.7).
    expect(h.runner.prompts[0]?.prompt).toBe(`Morning briefing\n\n${MEDIA_PROTOCOL_LINE}`);
    expect(h.runner.closedSessions).toHaveLength(1);
    expect(h.runner.closeCalls).toHaveLength(1);

    const messages: StoredMessage[] = listMessagesSince(db, 0);
    const notice = messages.find((m) => m.content.includes("⏰ cron brief"));
    expect(notice).toBeDefined();
    expect(notice?.content).toContain("Good morning: 3 tasks ready");

    const state = readCronState(db, "brief");
    expect(state?.lastStatus).toBe("ok");
    expect(state?.lastOutput).toBe("Good morning: 3 tasks ready");
    expect(state?.lastError).toBeNull();
    expect(state?.nextRunAt).toBeGreaterThan(0); // cron-based next_run_at persisted
  });

  test("agent-authored cron output (prompt job and monitor summary) is posted with { media: true } (spec §3.2)", async () => {
    const posted: { text: string; options?: { media?: boolean } }[] = [];
    const chat = {
      postSystemMessage: (text: string, options?: { media?: boolean }) => {
        posted.push({ text, options });
      },
    };
    const clock = makeClock(100);
    const cmd = scriptedCommand([commandResult("probe-out")]);
    const h = makeScheduler({
      jobs: [
        { id: "brief", intervalSec: 60, prompt: "Write the briefing." },
        { id: "watch", intervalSec: 120, monitorCommand: "./probe" },
      ],
      scripts: [{ text: "Briefing done. MEDIA:/tmp/report.md" }, { text: "monitor verdict" }],
      now: clock.now,
      runCommand: cmd.run,
      chat,
    });

    await h.scheduler.tickJob("brief");
    await h.scheduler.tickJob("watch");

    expect(posted).toHaveLength(2);
    // Prompt job: the model-authored final text honours MEDIA: (§3.2).
    expect(posted[0]!.text).toContain("⏰ cron brief");
    expect(posted[0]!.text).toContain("Briefing done. MEDIA:/tmp/report.md");
    expect(posted[0]!.options).toEqual({ media: true });
    // Monitor job: the agent summary is model-authored too, so it honours MEDIA:.
    expect(posted[1]!.text).toContain("⏰ cron watch");
    expect(posted[1]!.text).toContain("monitor verdict");
    expect(posted[1]!.options).toEqual({ media: true });
    // Both agent-run prompts tell the model about MEDIA: (spec §3.7), and only
    // those prompts: the monitor command's raw output is never the posted text.
    expect(h.runner.prompts[0]!.prompt).toContain("Write the briefing.");
    expect(h.runner.prompts[0]!.prompt.endsWith(`\n\n${MEDIA_PROTOCOL_LINE}`)).toBe(true);
  });

  test("monitor command failures and run failures are posted without media (spec §3.2)", async () => {
    const posted: { text: string; options?: { media?: boolean } }[] = [];
    const chat = {
      postSystemMessage: (text: string, options?: { media?: boolean }) => {
        posted.push({ text, options });
      },
    };
    const clock = makeClock(100);
    const cmd = scriptedCommand([commandResult("", { exitCode: 3, stderr: "boom" })]);
    const h = makeScheduler({
      jobs: [
        { id: "watch", intervalSec: 60, monitorCommand: "./probe" },
        { id: "brief", intervalSec: 120, prompt: "say hi" },
      ],
      scripts: [{ throw: new Error("model exploded") }],
      now: clock.now,
      runCommand: cmd.run,
      chat,
    });

    await h.scheduler.tickJob("watch");
    await h.scheduler.tickJob("brief");

    expect(posted).toHaveLength(2);
    for (const entry of posted) {
      expect(entry.text).toContain("⚠️ cron");
      expect(entry.options).toBeUndefined();
    }
  });

  test("permission requests during cron runs are auto-denied", async () => {
    const clock = makeClock(100);
    const cmd = scriptedCommand([commandResult("out")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 30, monitorCommand: "probe" }],
      scripts: [{ permission: { title: "Run shell", preview: "curl example" }, text: "done" }],
      now: clock.now,
      runCommand: cmd.run,
    });

    const r = await h.scheduler.tickJob("watch");
    expect(r.status).toBe("changed");
    expect(h.runner.decisions).toEqual(["deny"]);
  });

  test("systemPromptAppend: the default stays byte-identical and a plain string is used verbatim", async () => {
    const clock = makeClock(100);
    const defaulted = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
    });
    await defaulted.scheduler.tickJob("brief");
    expect(defaulted.runner.startCalls[0]?.systemPromptAppend).toBe(DEFAULT_CRON_SYSTEM_PROMPT_APPEND);
    expect(defaulted.runner.startCalls[0]?.systemPromptAppend).toContain("unattended scheduled job");

    const clock2 = makeClock(100);
    const plain = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock2.now,
      systemPromptAppend: "Custom cron note.",
    });
    await plain.scheduler.tickJob("brief");
    expect(plain.runner.startCalls[0]?.systemPromptAppend).toBe("Custom cron note.");
  });

  test("systemPromptAppend provider is evaluated once per session with fresh text", async () => {
    const clock = makeClock(100);
    let calls = 0;
    const h = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }, { text: "ok" }],
      now: clock.now,
      systemPromptAppend: () => {
        calls += 1;
        return `Skills index render #${calls}`;
      },
    });

    await h.scheduler.tickJob("brief");
    await h.scheduler.tickJob("brief");

    // Two runs -> exactly two evaluations, one per session.
    expect(calls).toBe(2);
    expect(h.runner.startCalls).toHaveLength(2);
    expect(h.runner.startCalls[0]?.systemPromptAppend).toBe("Skills index render #1");
    expect(h.runner.startCalls[1]?.systemPromptAppend).toBe("Skills index render #2");
  });

  test("monitor command failure: status error, output preserved, chat notice only on transition", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([
      commandResult("A"),
      commandResult("", { stderr: "boom", exitCode: 1 }),
      commandResult("", { stderr: "boom2", exitCode: 1 }),
    ]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: "first verdict" }],
      now: clock.now,
      runCommand: cmd.run,
    });

    await h.scheduler.tickJob("watch");
    expect(readCronState(h.db, "watch")?.lastOutput).toBe("A");
    expect(h.chatTexts()).toHaveLength(1); // changed notice

    clock.advance(60);
    const r2 = await h.scheduler.tickJob("watch");
    expect(r2.status).toBe("error");
    expect(r2.ranAcp).toBe(false);
    const state2 = readCronState(h.db, "watch");
    expect(state2?.lastOutput).toBe("A"); // preserved
    expect(state2?.lastStatus).toBe("error");
    expect(state2?.lastError).toContain("exit code 1");
    expect(state2?.lastError).toContain("boom");
    expect(h.factoryCalls()).toBe(1); // zero ACP calls on command failure
    const failuresAfterFirst = h.chatTexts().filter((t) => t.includes("monitor command failed"));
    expect(failuresAfterFirst).toHaveLength(1);

    clock.advance(60);
    const r3 = await h.scheduler.tickJob("watch");
    expect(r3.status).toBe("error");
    expect(h.chatTexts().filter((t) => t.includes("monitor command failed"))).toHaveLength(1); // silent repeat
    expect(h.factoryCalls()).toBe(1);
  });

  test("ACP run failure on a changed tick: output not updated, next tick retries and succeeds", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("out0"), commandResult("out1"), commandResult("out1")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: "first summary" }, { throw: new Error("agent exploded") }, { text: "second summary" }],
      now: clock.now,
      runCommand: cmd.run,
    });

    const r1 = await h.scheduler.tickJob("watch");
    expect(r1.status).toBe("changed");
    expect(readCronState(h.db, "watch")?.lastOutput).toBe("out0");

    clock.advance(60);
    const r2 = await h.scheduler.tickJob("watch");
    expect(r2.status).toBe("error");
    expect(r2.ranAcp).toBe(true);
    expect(r2.error).toContain("agent exploded");
    expect(readCronState(h.db, "watch")?.lastOutput).toBe("out0"); // NOT updated
    expect(readCronState(h.db, "watch")?.lastStatus).toBe("error");
    expect(h.chatTexts().some((t) => t.includes("run failed") && t.includes("agent exploded"))).toBe(true);

    clock.advance(60);
    const r3 = await h.scheduler.tickJob("watch");
    expect(r3.status).toBe("changed"); // retried with the same stdout
    expect(r3.ranAcp).toBe(true);
    expect(h.factoryCalls()).toBe(3);
    expect(readCronState(h.db, "watch")?.lastOutput).toBe("out1");
    expect(readCronState(h.db, "watch")?.lastStatus).toBe("changed");
  });

  test("quota exhaustion (thrown error or turn text) maps to an error mentioning quota", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("out"), commandResult("out2")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ throw: new AcpQuotaError("RESOURCE_EXHAUSTED (code 429)") }],
      now: clock.now,
      runCommand: cmd.run,
    });
    const r1 = await h.scheduler.tickJob("watch");
    expect(r1.status).toBe("error");
    expect(r1.ranAcp).toBe(true);
    expect(r1.error?.toLowerCase()).toContain("quota");
    expect(readCronState(h.db, "watch")?.lastOutput).toBeNull(); // not updated
    expect(readCronState(h.db, "watch")?.lastError?.toLowerCase()).toContain("quota");

    clock.advance(60);
    const quotaTextScript = makeScheduler({
      jobs: [{ id: "watch2", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: "RESOURCE_EXHAUSTED (code 429)" }],
      now: clock.now,
      runCommand: cmd.run,
    });
    const r2 = await quotaTextScript.scheduler.tickJob("watch2");
    expect(r2.status).toBe("error");
    expect(r2.error?.toLowerCase()).toContain("quota");
    expect(readCronState(quotaTextScript.db, "watch2")?.lastOutput).toBeNull();
  });

  test("secrets are redacted in prompts, chat messages, and cron_state columns", async () => {
    const clock = makeClock(1000);
    const secret = "s3cr3t-token";
    const cmd = scriptedCommand([
      commandResult(`token is ${secret} here`),
      commandResult("", { stderr: `failed with ${secret}`, exitCode: 1 }),
    ]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: `saw ${secret}` }],
      secrets: [secret],
      now: clock.now,
      runCommand: cmd.run,
    });

    await h.scheduler.tickJob("watch");
    expect(h.runner.prompts[0]?.prompt.includes(secret)).toBe(false);
    expect(h.runner.prompts[0]?.prompt).toContain("[REDACTED]");
    for (const text of h.chatTexts()) expect(text.includes(secret)).toBe(false);
    const state1 = readCronState(h.db, "watch");
    expect(state1?.lastOutput?.includes(secret)).toBe(false);
    expect(state1?.lastOutput).toContain("[REDACTED]");

    clock.advance(60);
    await h.scheduler.tickJob("watch"); // command fails -> last_error persisted
    const state2 = readCronState(h.db, "watch");
    expect(state2?.lastError?.includes(secret)).toBe(false);
    expect(state2?.lastError).toContain("[REDACTED]");
    for (const text of h.chatTexts()) expect(text.includes(secret)).toBe(false);
    const messages = listMessagesSince(h.db, 0);
    for (const message of messages) expect(message.content.includes(secret)).toBe(false);
  });

  test("state persists across scheduler restarts: unchanged on identical stdout", async () => {
    const clock = makeClock(1000);
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const cmd = scriptedCommand([commandResult("same-out"), commandResult("same-out")]);
    const chatLog: string[] = [];
    const chat = { postSystemMessage: (text: string) => void chatLog.push(text) };
    const firstRunner = new FakeRunner([{ text: "first verdict" }]);
    const first = new CronScheduler({
      db,
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      runnerFactory: () => firstRunner,
      chat,
      now: clock.now,
      runCommand: cmd.run,
      cwd: CRON_CWD,
    });
    const r1 = await first.tickJob("watch");
    expect(r1.status).toBe("changed");
    expect(readCronState(db, "watch")?.lastOutput).toBe("same-out");
    expect(chatLog).toHaveLength(1); // changed notice from the first scheduler

    const second = new CronScheduler({
      db,
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      runnerFactory: () => {
        throw new Error("restart scheduler must not run the agent");
      },
      chat,
      now: clock.now,
      runCommand: cmd.run,
      cwd: CRON_CWD,
    });
    clock.advance(60);
    const r = await second.tickJob("watch");
    expect(r.status).toBe("unchanged");
    expect(r.ranAcp).toBe(false);
    const state = readCronState(db, "watch");
    expect(state?.lastRunAt).toBe(1060);
    expect(state?.lastStatus).toBe("unchanged");
    expect(chatLog).toHaveLength(1); // no NEW chat message from the restart tick
  });

  test("constructor validation: CronConfigError names every offending job id", () => {
    const cases: { jobs: CronJobDefinition[]; expectIds: string[] }[] = [
      { jobs: [{ id: "neither", prompt: "x" }], expectIds: ["neither"] },
      { jobs: [{ id: "both", cron: "0 9 * * *", intervalSec: 60, prompt: "x" }], expectIds: ["both"] },
      { jobs: [{ id: "empty", cron: "0 9 * * *" }], expectIds: ["empty"] },
      { jobs: [{ id: "badcron", cron: "not a pattern", prompt: "x" }], expectIds: ["badcron"] },
      {
        jobs: [
          { id: "dup", cron: "0 9 * * *", prompt: "x" },
          { id: "dup", cron: "0 9 * * *", prompt: "x" },
        ],
        expectIds: ["dup"],
      },
      { jobs: [{ id: "zero", intervalSec: 0, prompt: "x" }], expectIds: ["zero"] },
    ];
    for (const { jobs, expectIds } of cases) {
      const db = openDatabase(":memory:");
      activeDbs.push(db);
      let thrown: unknown = null;
      try {
        new CronScheduler({
          db,
          jobs,
          runnerFactory: () => {
            throw new Error("unused");
          },
          chat: { postSystemMessage: () => undefined },
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CronConfigError);
      const message = thrown instanceof Error ? thrown.message : "";
      for (const id of expectIds) {
        expect(message).toContain(id);
      }
    }

    // Several problems at once -> the message lists EVERY problem.
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    let combined: unknown = null;
    try {
      new CronScheduler({
        db,
        jobs: [
          { id: "a-neither", prompt: "x" },
          { id: "b-badcron", cron: "nope nope", prompt: "x" },
          { id: "c-zero", intervalSec: 0, prompt: "x" },
        ],
        runnerFactory: () => {
          throw new Error("unused");
        },
        chat: { postSystemMessage: () => undefined },
      });
    } catch (err) {
      combined = err;
    }
    expect(combined).toBeInstanceOf(CronConfigError);
    const message = combined instanceof Error ? combined.message : "";
    expect(message).toContain("a-neither");
    expect(message).toContain("b-badcron");
    expect(message).toContain("c-zero");
  });

  test("concurrency guard: second tick of an in-flight job is skipped without running anything", async () => {
    const clock = makeClock(1000);
    const gate = deferred();
    const cmd = scriptedCommand([commandResult("v1")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: "slow verdict", wait: gate.promise }],
      now: clock.now,
      runCommand: cmd.run,
    });

    const inFlight = h.scheduler.tickJob("watch");
    await pollUntil(() => h.runner.prompts.length === 1);
    const skipped = await h.scheduler.tickJob("watch");
    expect(skipped).toEqual({ jobId: "watch", status: "skipped", ranAcp: false, lastRunAt: 0, nextRunAt: null });
    expect(h.runner.startCalls).toHaveLength(1);
    expect(cmd.calls()).toBe(1);

    gate.resolve();
    const result = await inFlight;
    expect(result.status).toBe("changed");
    // Guard released: a fresh tick runs again.
    clock.advance(60);
    const cmd2 = scriptedCommand([commandResult("v2")]);
    const h2 = makeScheduler({
      jobs: [{ id: "again", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ text: "second verdict" }],
      now: clock.now,
      runCommand: cmd2.run,
    });
    const again = await h2.scheduler.tickJob("again");
    expect(again.status).toBe("changed");
  });

  test("stop() aborts an in-flight run, closes the runner, and is safe to call twice", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("v1")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, monitorCommand: "probe" }],
      scripts: [{ hang: true }],
      now: clock.now,
      runCommand: cmd.run,
    });
    h.scheduler.start();
    expect(h.scheduler.running).toBe(true);

    const inFlight = h.scheduler.tickJob("watch");
    await pollUntil(() => h.runner.prompts.length === 1);
    await h.scheduler.stop();
    expect(h.scheduler.running).toBe(false);
    const result = await inFlight;
    expect(result.status).toBe("error");
    expect(result.ranAcp).toBe(true);
    expect(h.runner.closeCalls.length).toBeGreaterThanOrEqual(1);
    const state = readCronState(h.db, "watch");
    expect(state?.lastStatus).toBe("error");
    // Second stop() is harmless.
    await h.scheduler.stop();
    expect(h.scheduler.running).toBe(false);
  });

  test("start()/stop(): named croner jobs, next_run_at persistence, interval anchoring", async () => {
    const clock = makeClock(1000);
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chatLog: string[] = [];
    const chat = { postSystemMessage: (text: string) => void chatLog.push(text) };
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "cronjob", cron: "0 9 * * *", prompt: "x" },
        { id: "ivjob", intervalSec: 60, prompt: "x" },
      ],
      runnerFactory: () => {
        throw new Error("scheduling test must not run the agent");
      },
      chat,
      now: clock.now,
    });
    // Seed previous run for the interval job: now - 10.
    db.run("INSERT INTO cron_state (job_id, last_run_at) VALUES (?, ?)", ["ivjob", 990]);

    scheduler.start();
    expect(scheduler.running).toBe(true);
    const names = scheduledJobs.map((j) => j.name);
    expect(names).toContain("herald:cronjob");

    const expectedCronNext = Math.floor(
      (new Cron("0 9 * * *").nextRun(new Date(1000 * 1000))?.getTime() ?? 0) / 1000,
    );
    expect(readCronState(db, "cronjob")?.nextRunAt).toBe(expectedCronNext);
    expect(readCronState(db, "ivjob")?.nextRunAt).toBe(990 + 60); // anchored to last_run_at

    await scheduler.stop();
    expect(scheduler.running).toBe(false);
    expect(scheduledJobs.map((j) => j.name)).not.toContain("herald:cronjob");
    expect(readCronState(db, "cronjob")?.nextRunAt).toBe(expectedCronNext); // kept as-is on stop
    expect(readCronState(db, "ivjob")?.nextRunAt).toBe(1050);

    // Interval job with NO state: next_run_at = now + intervalSec.
    const db2 = openDatabase(":memory:");
    activeDbs.push(db2);
    const scheduler2 = new CronScheduler({
      db: db2,
      jobs: [{ id: "iv2", intervalSec: 60, prompt: "x" }],
      runnerFactory: () => {
        throw new Error("unused");
      },
      chat,
      now: clock.now,
    });
    scheduler2.start();
    expect(readCronState(db2, "iv2")?.nextRunAt).toBe(1000 + 60);
    await scheduler2.stop();
  });

  test("timezone-aware cron next_run_at (Europe/Minsk)", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("out")]);
    const h = makeScheduler({
      jobs: [{ id: "tz", cron: "0 9 * * *", timezone: "Europe/Minsk", prompt: "brief" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      runCommand: cmd.run,
    });
    const r = await h.scheduler.tickJob("tz", new Date("2026-12-15T10:02:00Z"));
    expect(r.status).toBe("ok");
    const expected = Math.floor(Date.parse("2026-12-16T06:00:00Z") / 1000); // 09:00 Minsk next day
    expect(r.nextRunAt).toBe(expected);
    expect(readCronState(h.db, "tz")?.nextRunAt).toBe(expected);
  });

  test("default runCommand executes via /bin/sh -c (printf hello, exitCode 0)", async () => {
    const result = await defaultRunCommand("printf hello", {
      cwd: os.tmpdir(),
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello");
    expect(result.timedOut).toBe(false);

    // End-to-end: a monitor job using the scheduler's default runCommand.
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "shell", intervalSec: 60, monitorCommand: "printf hello" }],
      scripts: [{ text: "shell said hello" }],
      now: clock.now,
      cwd: os.tmpdir(),
    });
    const r = await h.scheduler.tickJob("shell");
    expect(r.status).toBe("changed");
    expect(h.runner.prompts[0]?.prompt).toContain("hello");
    expect(readCronState(h.db, "shell")?.lastOutput).toBe("hello");
  });

  test("default runCommand escalates to SIGKILL when a timed-out command ignores SIGTERM", async () => {
    // `trap '' TERM` makes the shell and its exec'd sleep ignore SIGTERM, so
    // only the SIGKILL escalation (2 s after the timeout) can end the run.
    const started = Date.now();
    const result = await defaultRunCommand("trap '' TERM; sleep 61.234", {
      cwd: os.tmpdir(),
      signal: new AbortController().signal,
      timeoutMs: 200,
    });
    const elapsed = Date.now() - started;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(elapsed).toBeLessThan(8000); // would hang ~61 s without the SIGKILL escalation
  }, 15_000);

  test("listJobs exposes job definitions with their persisted state", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("out")]);
    const h = makeScheduler({
      jobs: [
        { id: "watch", intervalSec: 60, monitorCommand: "probe" },
        { id: "touched", cron: "0 9 * * *", prompt: "x" },
      ],
      scripts: [{ text: "verdict" }],
      now: clock.now,
      runCommand: cmd.run,
    });
    expect(h.scheduler.listJobs()).toHaveLength(2);
    expect(h.scheduler.listJobs()[0]?.state).toBeNull(); // nothing run yet
    await h.scheduler.tickJob("watch");
    const statuses = h.scheduler.listJobs();
    expect(statuses[0]?.job.id).toBe("watch");
    expect(statuses[0]?.state?.lastStatus).toBe("changed");
    expect(statuses[1]?.state).toBeNull();
  });

  test("tickJob throws for an unknown job id", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "known", intervalSec: 60, prompt: "x" }],
      now: clock.now,
    });
    let thrown: unknown = null;
    try {
      await h.scheduler.tickJob("ghost");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown instanceof Error ? thrown.message : "").toBe("Unknown cron job: ghost");
  });

  test("run timeout maps to an error and aborts the turn", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("out")]);
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const runner = new FakeRunner([{ hang: true }]);
    let factoryCalls = 0;
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "slow", intervalSec: 60, monitorCommand: "probe" }],
      runnerFactory: () => {
        factoryCalls += 1;
        return runner;
      },
      chat: { postSystemMessage: () => undefined },
      now: clock.now,
      runCommand: cmd.run,
      runTimeoutMs: 50,
      cwd: CRON_CWD,
    });
    const r = await scheduler.tickJob("slow");
    expect(r.status).toBe("error");
    expect(r.ranAcp).toBe(true);
    expect(r.error?.toLowerCase()).toContain("timed out");
    expect(readCronState(db, "slow")?.lastStatus).toBe("error");
    expect(factoryCalls).toBe(1);
    expect(runner.closeCalls).toHaveLength(1);
  });
});

// -------------------------------------------------------------------------
// updateJobs: hot reload (chat-ops spec §5.2)
// -------------------------------------------------------------------------

describe("scheduler.updateJobs", () => {
  test("invalid list throws CronConfigError, changes nothing, and the old job keeps firing", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "keep", intervalSec: 1, prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();

    // Duplicate id -> invalid. Nothing may change: same listJobs, old timers alive.
    expect(() =>
      h.scheduler.updateJobs([
        { id: "keep", intervalSec: 1, prompt: "x" },
        { id: "keep", intervalSec: 30, prompt: "y" },
      ]),
    ).toThrow(CronConfigError);
    expect(h.scheduler.listJobs().map((s) => s.job.id)).toEqual(["keep"]);

    await pollUntil(() => h.runner.prompts.length >= 1, 5000);
    expect(h.runner.prompts[0]?.prompt).toContain("x");
  });

  test("added interval job fires without a restart; unchanged job's timers stay anchored", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "old", intervalSec: 60, prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();
    expect(readCronState(h.db, "old")?.nextRunAt).toBe(1000 + 60);

    const update = h.scheduler.updateJobs([
      { id: "old", intervalSec: 60, prompt: "x" },
      { id: "fresh", intervalSec: 1, prompt: "y" },
    ]);
    expect(update).toEqual({ added: ["fresh"], removed: [], updated: [], unchanged: ["old"] });
    expect(h.scheduler.listJobs().map((s) => s.job.id)).toEqual(["old", "fresh"]);

    // The new job fires on its own ~1 s later; the scheduler was never restarted.
    await pollUntil(() => h.runner.prompts.length >= 1, 5000);
    expect(h.runner.prompts[0]?.prompt).toContain("y");
    await pollUntil(() => h.runner.prompts.length >= 2, 3000); // repeating cadence

    // The unchanged job's next_run_at was NOT re-anchored by the update.
    expect(readCronState(h.db, "old")?.nextRunAt).toBe(1000 + 60);
  });

  test("removed interval job never fires again; tickJob rejects; cron_state row survives", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "doomed", intervalSec: 1, prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();
    await pollUntil(() => h.runner.prompts.length >= 1, 5000);

    const update = h.scheduler.updateJobs([]);
    expect(update).toEqual({ added: [], removed: ["doomed"], updated: [], unchanged: [] });
    expect(h.scheduler.listJobs()).toEqual([]);

    // The repeating timer was cleared: no further fires within its cadence.
    await sleep(2200);
    expect(h.runner.prompts.length).toBe(1);

    // tickJob reflects the new list immediately.
    let tickError: unknown = null;
    try {
      await h.scheduler.tickJob("doomed");
    } catch (err) {
      tickError = err;
    }
    expect(tickError instanceof Error ? tickError.message : "").toBe("Unknown cron job: doomed");

    // History is never deleted: re-adding the same id would resume from it.
    expect(readCronState(h.db, "doomed")).not.toBeNull();
  });

  test("removed cron-pattern job's handle is gone (advance past the schedule -> no run)", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      // 6-field pattern with seconds: fires about once per second (real wall clock).
      jobs: [{ id: "everysec", cron: "* * * * * *", prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();
    await pollUntil(() => h.runner.prompts.length >= 1, 5000);

    h.scheduler.updateJobs([]);
    expect(scheduledJobs.map((j) => j.name)).not.toContain("herald:everysec");

    await sleep(2200);
    expect(h.runner.prompts.length).toBe(1); // schedule passed, no run happened
  });

  test("updated job (intervalSec 60 -> 1) fires at the new cadence", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "cadence", intervalSec: 60, prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();
    // The 60 s cadence would not fire within the test window.
    expect(readCronState(h.db, "cadence")?.nextRunAt).toBe(1060);

    const update = h.scheduler.updateJobs([{ id: "cadence", intervalSec: 1, prompt: "x" }]);
    expect(update).toEqual({ added: [], removed: [], updated: ["cadence"], unchanged: [] });

    await pollUntil(() => h.runner.prompts.length >= 1, 5000);
    await pollUntil(() => h.runner.prompts.length >= 2, 3000); // new 1 s cadence continues
  });

  test("unchanged job's next_run_at is byte-identical before/after", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "steady", intervalSec: 60, prompt: "x" }],
      now: clock.now,
    });
    h.scheduler.start();
    const before = readCronState(h.db, "steady")?.nextRunAt;
    expect(before).toBe(1060);

    const update = h.scheduler.updateJobs([{ id: "steady", intervalSec: 60, prompt: "x" }]);
    expect(update).toEqual({ added: [], removed: [], updated: [], unchanged: ["steady"] });
    expect(readCronState(h.db, "steady")?.nextRunAt).toBe(before);
  });

  test("paused -> unpaused registers a timer with non-null next_run_at; unpaused -> paused clears it", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "gate", intervalSec: 1, prompt: "x", paused: true }],
      now: clock.now,
    });
    h.scheduler.start();
    expect(readCronState(h.db, "gate")?.nextRunAt).toBeNull();

    const resume = h.scheduler.updateJobs([{ id: "gate", intervalSec: 1, prompt: "x" }]);
    expect(resume.updated).toEqual(["gate"]);
    expect(readCronState(h.db, "gate")?.nextRunAt).toBe(1001); // now + intervalSec
    await pollUntil(() => h.runner.prompts.length >= 1, 5000); // timer registered

    const pause = h.scheduler.updateJobs([{ id: "gate", intervalSec: 1, prompt: "x", paused: true }]);
    expect(pause.updated).toEqual(["gate"]);
    expect(readCronState(h.db, "gate")?.nextRunAt).toBeNull();
    await sleep(2200);
    expect(h.runner.prompts.length).toBe(1); // timer cleared, no further fires
  });

  test("before start() only definitions are swapped; a later start() registers the new list", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [{ id: "cold", intervalSec: 60, prompt: "x" }],
      now: clock.now,
    });
    const update = h.scheduler.updateJobs([{ id: "warmed", intervalSec: 1, prompt: "x" }]);
    expect(update).toEqual({ added: ["warmed"], removed: ["cold"], updated: [], unchanged: [] });
    expect(h.scheduler.listJobs().map((s) => s.job.id)).toEqual(["warmed"]);
    expect(readCronState(h.db, "warmed")).toBeNull(); // no timers before start()

    h.scheduler.start();
    expect(readCronState(h.db, "warmed")?.nextRunAt).toBe(1001);
    await pollUntil(() => h.runner.prompts.length >= 1, 5000);
  });

  test("the returned diff classifies added / removed / updated / unchanged correctly", async () => {
    const clock = makeClock(1000);
    const h = makeScheduler({
      jobs: [
        { id: "same", intervalSec: 60, prompt: "x" },
        { id: "changed", intervalSec: 60, prompt: "x" },
        { id: "gone", intervalSec: 60, prompt: "x" },
      ],
      now: clock.now,
    });
    h.scheduler.start();

    const update = h.scheduler.updateJobs([
      { id: "same", intervalSec: 60, prompt: "x" },
      { id: "changed", intervalSec: 30, prompt: "x" }, // schedule edited
      { id: "added-id", intervalSec: 60, prompt: "x" }, // new id
    ]);
    expect(update).toEqual({ added: ["added-id"], removed: ["gone"], updated: ["changed"], unchanged: ["same"] });
    expect(h.scheduler.listJobs().map((s) => s.job.id)).toEqual(["same", "changed", "added-id"]);
  });

  test("deep compare ignores key order: a key-reordered definition is unchanged", () => {
    const h = makeScheduler({
      jobs: [{ id: "reorder", prompt: "x", intervalSec: 60 } as unknown as CronJobDefinition],
    });
    const update = h.scheduler.updateJobs([{ id: "reorder", intervalSec: 60, prompt: "x" }]);
    expect(update.unchanged).toEqual(["reorder"]);
    expect(update.updated).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// onJobFired — the `cron_fired` lifecycle hook (Task 22, chat-ops spec §6)
// ---------------------------------------------------------------------------

describe("onJobFired (cron_fired lifecycle hook)", () => {
  type Fired = Parameters<NonNullable<CronSchedulerDeps["onJobFired"]>>[0];

  test("prompt and monitor ticks report their kind and status; exitCode is null", async () => {
    const clock = makeClock(1000);
    const cmd = scriptedCommand([commandResult("a"), commandResult("a"), commandResult("b")]);
    const fired: Fired[] = [];
    const h = makeScheduler({
      jobs: [
        { id: "brief", intervalSec: 60, prompt: "Daily brief" },
        { id: "watch", intervalSec: 60, monitorCommand: "./probe", prompt: "Summarize." },
      ],
      scripts: [{ text: "brief" }, { text: "changed" }, { text: "changed again" }],
      now: clock.now,
      runCommand: cmd.run,
      onJobFired: (info) => fired.push({ ...info }),
    });

    const brief = await h.scheduler.tickJob("brief");
    expect(brief.status).toBe("ok");
    const first = await h.scheduler.tickJob("watch");
    expect(first.status).toBe("changed");
    clock.advance(60);
    const same = await h.scheduler.tickJob("watch");
    expect(same.status).toBe("unchanged");
    expect(fired).toEqual([
      { jobId: "brief", kind: "prompt", status: "ok", exitCode: null },
      { jobId: "watch", kind: "monitor", status: "changed", exitCode: null },
      { jobId: "watch", kind: "monitor", status: "unchanged", exitCode: null },
    ]);
  });

  test("a failing monitor command reports error; a paused tick never fires; an in-flight tick fires once", async () => {
    const cmd = scriptedCommand([commandResult("", { exitCode: 2, stderr: "boom" })]);
    const fired: Fired[] = [];
    const h = makeScheduler({
      jobs: [
        { id: "broken", intervalSec: 60, monitorCommand: "./probe" },
        { id: "paused", intervalSec: 60, prompt: "x", paused: true },
      ],
      now: makeClock(1000).now,
      runCommand: cmd.run,
      onJobFired: (info) => fired.push({ ...info }),
    });

    const paused = await h.scheduler.tickJob("paused");
    expect(paused.status).toBe("skipped");
    const failing = await h.scheduler.tickJob("broken");
    expect(failing.status).toBe("error");
    expect(fired).toEqual([{ jobId: "broken", kind: "monitor", status: "error", exitCode: null }]);
  });

  test("a second tickJob while one is in flight returns skipped and does not fire twice", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fired: Fired[] = [];
    const h = makeScheduler({
      jobs: [{ id: "slow", intervalSec: 60, monitorCommand: "./probe", prompt: "Summarize." }],
      scripts: [{ text: "summary" }],
      now: makeClock(1000).now,
      runCommand: async () => {
        await gate;
        return commandResult("changed");
      },
      onJobFired: (info) => fired.push({ ...info }),
    });

    const first = h.scheduler.tickJob("slow");
    const second = await h.scheduler.tickJob("slow");
    expect(second.status).toBe("skipped");
    expect(fired).toEqual([]);
    release();
    expect((await first).status).toBe("changed");
    expect(fired).toEqual([{ jobId: "slow", kind: "monitor", status: "changed", exitCode: null }]);
  });

  test("a script tick carries its exit code; a throwing listener never breaks the tick", async () => {
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const fired: Fired[] = [];
    const cwd = mkdtempSync(join(os.tmpdir(), "herald-cron-fired-"));
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "ok-script", intervalSec: 60, scriptCommand: "printf done" },
        { id: "bad-script", intervalSec: 60, scriptCommand: "exit 4" },
      ],
      runnerFactory: () => {
        throw new Error("script jobs never need a runner");
      },
      chat: { postSystemMessage: () => {} },
      cwd,
      onJobFired: (info) => {
        fired.push({ ...info });
        throw new Error("listener exploded");
      },
    });
    activeStops.push(() => scheduler.stop());

    const ok = await scheduler.tickJob("ok-script");
    expect(ok.status).toBe("ok");
    const bad = await scheduler.tickJob("bad-script");
    expect(bad.status).toBe("error");
    expect(fired).toEqual([
      { jobId: "ok-script", kind: "script", status: "ok", exitCode: 0 },
      { jobId: "bad-script", kind: "script", status: "error", exitCode: 4 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Project facts (memory-facts II spec §4.2)
// ---------------------------------------------------------------------------

describe("cron project facts (memory-facts II spec §4.2)", () => {
  const FACTS_TEXT = "- Tests run offline.\n- Never push main.";
  /** What `renderProjectFactsAppendix` renders for the `demo` project with FACTS_TEXT on disk. */
  const FACTS_APPENDIX = `Project facts (demo) — what is true about this repository in every task:\n${FACTS_TEXT}`;
  const tempHomes: string[] = [];

  /** A hub home; with `facts`, `projects/demo/memory.md` holds that text behind a comment. */
  function makeHome(facts?: string): string {
    const home = mkdtempSync(join(os.tmpdir(), "herald-cron-facts-"));
    tempHomes.push(home);
    if (facts !== undefined) {
      mkdirSync(join(home, "projects", "demo"), { recursive: true });
      writeFileSync(join(home, "projects", "demo", "memory.md"), `<!-- demo facts -->\n${facts}\n`);
    }
    return home;
  }

  afterEach(() => {
    for (const dir of tempHomes.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a prompt job with `project` gets the facts appendix AFTER the effective systemPromptAppend (default, plain string, per-session provider)", async () => {
    const home = makeHome(FACTS_TEXT);
    const config = makeConfig();
    const clock = makeClock(100);

    const defaulted = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      homeDir: home,
      config,
    });
    await defaulted.scheduler.tickJob("brief");
    expect(defaulted.runner.startCalls[0]?.systemPromptAppend).toBe(`${DEFAULT_CRON_SYSTEM_PROMPT_APPEND}\n\n${FACTS_APPENDIX}`);

    const plain = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      systemPromptAppend: "Custom cron note.",
      homeDir: home,
      config,
    });
    await plain.scheduler.tickJob("brief");
    expect(plain.runner.startCalls[0]?.systemPromptAppend).toBe(`Custom cron note.\n\n${FACTS_APPENDIX}`);

    let calls = 0;
    const provider = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }, { text: "ok" }],
      now: clock.now,
      systemPromptAppend: () => `Skills index render #${++calls}`,
      homeDir: home,
      config,
    });
    await provider.scheduler.tickJob("brief");
    await provider.scheduler.tickJob("brief");
    // The provider is still evaluated exactly once per session; the facts follow its text.
    expect(calls).toBe(2);
    expect(provider.runner.startCalls.map((call) => call.systemPromptAppend)).toEqual([
      `Skills index render #1\n\n${FACTS_APPENDIX}`,
      `Skills index render #2\n\n${FACTS_APPENDIX}`,
    ]);
  });

  test("the prompt sent to the model is untouched by `project` (only the system prompt append changes)", async () => {
    const home = makeHome(FACTS_TEXT);
    const clock = makeClock(100);
    const withProject = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      homeDir: home,
      config: makeConfig(),
    });
    const withoutProject = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      homeDir: home,
      config: makeConfig(),
    });
    await withProject.scheduler.tickJob("brief");
    await withoutProject.scheduler.tickJob("brief");
    expect(withProject.runner.prompts[0]?.prompt).toBe(withoutProject.runner.prompts[0]?.prompt);
    expect(withProject.runner.startCalls[0]?.systemPromptAppend).toContain(FACTS_APPENDIX);
    expect(withoutProject.runner.startCalls[0]?.systemPromptAppend).not.toContain("Project facts");
  });

  test("PIN: without `project` the append is byte-identical to today, even with a facts file, homeDir and config present", async () => {
    const home = makeHome(FACTS_TEXT);
    const config = makeConfig();
    const clock = makeClock(100);

    const defaulted = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      homeDir: home,
      config,
    });
    await defaulted.scheduler.tickJob("brief");
    expect(defaulted.runner.startCalls[0]?.systemPromptAppend).toBe(DEFAULT_CRON_SYSTEM_PROMPT_APPEND);

    const plain = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      systemPromptAppend: "Custom cron note.",
      homeDir: home,
      config,
    });
    await plain.scheduler.tickJob("brief");
    expect(plain.runner.startCalls[0]?.systemPromptAppend).toBe("Custom cron note.");
  });

  test("the appendix is \"\" — the session gets exactly the base — when the facts file is absent, comment-only or unreadable", async () => {
    const config = makeConfig();
    const base = "Custom cron note.";
    const cases: Array<[string, string]> = [
      ["absent", makeHome()],
      ["comment-only", makeHome("<!-- nothing yet -->\n")],
    ];
    // Unreadable: a directory with the file's name.
    const unreadable = makeHome();
    mkdirSync(join(unreadable, "projects", "demo", "memory.md"), { recursive: true });
    cases.push(["unreadable", unreadable]);

    for (const [label, home] of cases) {
      const clock = makeClock(100);
      const h = makeScheduler({
        jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
        scripts: [{ text: "ok" }],
        now: clock.now,
        systemPromptAppend: base,
        homeDir: home,
        config,
      });
      const result = await h.scheduler.tickJob("brief");
      expect(result.status).toBe("ok");
      expect(h.runner.startCalls[0]?.systemPromptAppend).toBe(base);
      expect(label.length).toBeGreaterThan(0);
    }
  });

  test("the facts are read at every session start: a fact saved between two runs reaches the next run", async () => {
    const home = makeHome(FACTS_TEXT);
    const config = makeConfig();
    const clock = makeClock(100);
    const h = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }, { text: "ok" }],
      now: clock.now,
      systemPromptAppend: "Custom cron note.",
      homeDir: home,
      config,
    });
    await h.scheduler.tickJob("brief");
    expect(h.runner.startCalls[0]?.systemPromptAppend).toBe(`Custom cron note.\n\n${FACTS_APPENDIX}`);

    writeFileSync(join(home, "projects", "demo", "memory.md"), `${FACTS_TEXT}\n- New fact saved later.`);
    await h.scheduler.tickJob("brief");
    expect(h.runner.startCalls[1]?.systemPromptAppend).toBe(
      `Custom cron note.\n\n${FACTS_APPENDIX}\n- New fact saved later.`,
    );
  });

  test("a script job with `project` never starts a session: no runner, no appendix, output as before", async () => {
    const home = makeHome(FACTS_TEXT);
    const clock = makeClock(100);
    const h = makeScheduler({
      jobs: [{ id: "backup", intervalSec: 60, project: "demo", scriptCommand: "printf hello" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      systemPromptAppend: "Custom cron note.",
      cwd: home,
      homeDir: home,
      config: makeConfig(),
    });
    const result = await h.scheduler.tickJob("backup");
    expect(result.status).toBe("ok");
    expect(result.output).toBe("hello");
    expect(result.ranAcp).toBe(false);
    expect(h.factoryCalls()).toBe(0);
    expect(h.runner.startCalls).toHaveLength(0);
  });

  test("a monitor job with `project` is unchanged: its changed-output turn gets exactly the base append", async () => {
    const home = makeHome(FACTS_TEXT);
    const clock = makeClock(100);
    const command = scriptedCommand([commandResult("first"), commandResult("second")]);
    const h = makeScheduler({
      jobs: [{ id: "watch", intervalSec: 60, project: "demo", monitorCommand: "echo x", prompt: "Summarize." }],
      scripts: [{ text: "summary 1" }, { text: "summary 2" }],
      now: clock.now,
      runCommand: command.run,
      homeDir: home,
      config: makeConfig(),
    });
    await h.scheduler.tickJob("watch");
    await h.scheduler.tickJob("watch");
    expect(h.runner.startCalls).toHaveLength(2);
    expect(h.runner.startCalls.map((call) => call.systemPromptAppend)).toEqual([
      DEFAULT_CRON_SYSTEM_PROMPT_APPEND,
      DEFAULT_CRON_SYSTEM_PROMPT_APPEND,
    ]);
    expect(h.runner.startCalls[0]?.systemPromptAppend).not.toContain("Project facts");
  });

  test("without the homeDir or the config dep a job with `project` runs as before (exactly the base)", async () => {
    const home = makeHome(FACTS_TEXT);
    const config = makeConfig();
    const base = "Custom cron note.";
    for (const deps of [{ homeDir: home }, { config }]) {
      const clock = makeClock(100);
      const h = makeScheduler({
        jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
        scripts: [{ text: "ok" }],
        now: clock.now,
        systemPromptAppend: base,
        ...deps,
      });
      const result = await h.scheduler.tickJob("brief");
      expect(result.status).toBe("ok");
      expect(h.runner.startCalls[0]?.systemPromptAppend).toBe(base);
    }
  });

  test("a project removed from the config after the job was created: the job still runs, without the appendix (spec §7)", async () => {
    const home = makeHome(FACTS_TEXT);
    const clock = makeClock(100);
    const config = appConfigSchema.parse({
      profile: "tests",
      projects: [{ slug: "other", paths: ["/tmp/other"] }],
    });
    const h = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      systemPromptAppend: "Custom cron note.",
      homeDir: home,
      config,
    });
    const result = await h.scheduler.tickJob("brief");
    expect(result.status).toBe("ok");
    expect(result.ranAcp).toBe(true);
    expect(h.runner.startCalls[0]?.systemPromptAppend).toBe("Custom cron note.");
  });

  test("an empty-string append stays empty and the facts alone are sent when the base is empty", async () => {
    const home = makeHome(FACTS_TEXT);
    const clock = makeClock(100);
    const h = makeScheduler({
      jobs: [{ id: "brief", intervalSec: 60, project: "demo", prompt: "ping" }],
      scripts: [{ text: "ok" }],
      now: clock.now,
      systemPromptAppend: "",
      homeDir: home,
      config: makeConfig(),
    });
    await h.scheduler.tickJob("brief");
    expect(h.runner.startCalls[0]?.systemPromptAppend).toBe(FACTS_APPENDIX);
  });
});
