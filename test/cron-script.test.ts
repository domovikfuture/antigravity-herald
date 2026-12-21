// Tests for script-only cron jobs (chat-ops spec §4.1, Task 20).
//
// Coverage (offline, real /bin/sh scripts in a temp hub home):
// - a script job posts its output on schedule with ZERO ACP sessions
// - /bin/sh -c in the hub home cwd with the sanitized buildSafeAcpEnv environment
// - stdout+stderr combination, timeout with process-group kill
// - output tail bound (20 000 chars) and secret redaction (redact BEFORE truncating)
// - delivery per `deliver` mode: always, on-change, non-empty, failure
// - MEDIA: lines are never honoured (no media option passed to the chat sink)
// - paused jobs are skipped by tickJob and get no timer from start()
// - a script job never creates a runner

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { HUB_SECRET_ENV_KEYS } from "../src/acp/env";
import { REDACTED } from "../src/redact";
import { CronScheduler, readCronState, type CronChatSink } from "../src/cron/scheduler";

// ---------------------------------------------------------------------------
// Harness: temp hub home, real db, chat sink spy, runnerFactory spy
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
const activeDbs: Database[] = [];
const activeStops: Array<() => Promise<void>> = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-cron-script-"));
  tempDirs.push(dir);
  return dir;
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

interface ChatCall {
  text: string;
  options: { media?: boolean } | undefined;
}

afterEach(async () => {
  for (const stop of activeStops.splice(0)) {
    await stop();
  }
  for (const db of activeDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("cron script jobs (chat-ops spec §4.1)", () => {
  test("posts on schedule with zero ACP sessions", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    let factoryCalls = 0;
    const chat: CronChatSink = {
      postSystemMessage: (text: string, options?: { media?: boolean }) => {
        chats.push({ text, options });
      },
    };
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "hello", intervalSec: 1, scriptCommand: "echo hello from script" }],
      runnerFactory: () => {
        factoryCalls += 1;
        throw new Error("runnerFactory must never be called for a script job");
      },
      chat,
      cwd,
    });
    activeStops.push(() => scheduler.stop());
    scheduler.start();

    await pollUntil(() => chats.length >= 1, 5000);
    await scheduler.stop();

    expect(factoryCalls).toBe(0);
    expect(chats).toHaveLength(1);
    expect(chats[0]!.text.startsWith("⚙️ cron hello (exit 0)")).toBe(true);
    expect(chats[0]!.text).toContain("hello from script");
    expect(chats[0]!.options).toBeUndefined();
    const state = readCronState(db, "hello");
    expect(state?.lastStatus).toBe("ok");
    expect(state?.lastExitCode).toBe(0);
    expect(state?.lastOutput).toBe("hello from script");
  });

  test("spawns /bin/sh -c in the hub home with the sanitized env", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "pwd", intervalSec: 60, scriptCommand: "pwd" },
        { id: "shell", intervalSec: 60, scriptCommand: "echo $0" },
        { id: "env", intervalSec: 60, scriptCommand: "printenv TELEGRAM_BOT_TOKEN; printenv DAEMON_TOKEN; echo env-done" },
      ],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });

    const pwdResult = await scheduler.tickJob("pwd");
    expect(pwdResult.status).toBe("ok");
    expect(pwdResult.output).toBe(realpathSync(cwd));
    expect(pwdResult.exitCode).toBe(0);

    const shellResult = await scheduler.tickJob("shell");
    expect(shellResult.output?.startsWith("/bin/sh")).toBe(true);

    // buildSafeAcpEnv strips every hub secret env key: set both, expect neither.
    const saved = HUB_SECRET_ENV_KEYS.map((key) => [key, process.env[key]] as const);
    for (const key of HUB_SECRET_ENV_KEYS) process.env[key] = "script-leak-check";
    try {
      const envResult = await scheduler.tickJob("env");
      expect(envResult.output).toBe("env-done");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("stderr is part of the output", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "both", intervalSec: 60, scriptCommand: "echo out; echo err 1>&2" }],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: () => undefined },
      cwd,
    });
    const result = await scheduler.tickJob("both");
    expect(result.output).toBe("out\nerr");
    expect(readCronState(db, "both")?.lastOutput).toBe("out\nerr");
  });

  test("deliver=always posts every tick; non-empty skips an empty output", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "always", intervalSec: 60, scriptCommand: "echo tick", deliver: "always" },
        { id: "nonempty", intervalSec: 60, scriptCommand: "cat \"$PWD/flag\"", deliver: "non-empty" },
      ],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });

    writeFileSync(join(cwd, "flag"), "");
    const empty1 = await scheduler.tickJob("nonempty");
    expect(empty1.delivered).toBe(false);
    expect(empty1.status).toBe("ok");
    const empty2 = await scheduler.tickJob("nonempty");
    expect(empty2.delivered).toBe(false);
    expect(chats.some((call) => call.text.includes("cron nonempty"))).toBe(false);

    writeFileSync(join(cwd, "flag"), "something happened\n");
    const filled = await scheduler.tickJob("nonempty");
    expect(filled.delivered).toBe(true);
    expect(filled.status).toBe("ok");
    expect(filled.output).toBe("something happened");
    expect(chats.some((call) => call.text.includes("cron nonempty"))).toBe(true);

    const always1 = await scheduler.tickJob("always");
    const always2 = await scheduler.tickJob("always");
    expect(always1.delivered).toBe(true);
    expect(always2.delivered).toBe(true);
    expect(readCronState(db, "always")?.lastStatus).toBe("ok");
    expect(readCronState(db, "always")?.lastExitCode).toBe(0);
  });

  test("deliver=failure skips exit 0 and posts exit != 0", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    // The flag file holds the exit code the script must return (the probe line
    // keeps the output non-empty so the posted text can be checked too).
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "flaky", intervalSec: 60, scriptCommand: "code=$(cat \"$PWD/flag\"); echo probe=$code; exit \"$code\"", deliver: "failure" },
      ],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });

    writeFileSync(join(cwd, "flag"), "0");
    const good = await scheduler.tickJob("flaky");
    expect(good.delivered).toBe(false);
    expect(good.status).toBe("ok");
    expect(chats).toHaveLength(0);

    writeFileSync(join(cwd, "flag"), "7");
    const bad = await scheduler.tickJob("flaky");
    expect(bad.delivered).toBe(true);
    expect(bad.status).toBe("error");
    expect(bad.error).toBe("script exited with code 7");
    expect(chats).toHaveLength(1);
    expect(chats[0]!.text.startsWith("⚙️ cron flaky (exit 7)")).toBe(true);
    expect(readCronState(db, "flaky")?.lastStatus).toBe("error");
    expect(readCronState(db, "flaky")?.lastExitCode).toBe(7);
  });

  test("deliver=on-change posts once for identical runs and again when the output changes", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "watch", intervalSec: 60, scriptCommand: "cat \"$PWD/flag\"", deliver: "on-change" }],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });

    writeFileSync(join(cwd, "flag"), "v1\n");
    const first = await scheduler.tickJob("watch");
    expect(first.delivered).toBe(true);
    expect(first.status).toBe("ok");

    const same = await scheduler.tickJob("watch");
    expect(same.delivered).toBe(false);
    expect(same.status).toBe("unchanged");
    // Persisted last_status stays ok|error (never "unchanged" for script jobs).
    expect(readCronState(db, "watch")?.lastStatus).toBe("ok");

    writeFileSync(join(cwd, "flag"), "v2\n");
    const changed = await scheduler.tickJob("watch");
    expect(changed.delivered).toBe(true);
    expect(changed.status).toBe("ok");
    expect(changed.output).toBe("v2");
    expect(chats).toHaveLength(2);
  });

  test("exit code != 0 -> status error, last_error, header shows the code", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "boom", intervalSec: 60, scriptCommand: "echo before; exit 3" }],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });
    const result = await scheduler.tickJob("boom");
    expect(result.status).toBe("error");
    expect(result.error).toBe("script exited with code 3");
    expect(result.exitCode).toBe(3);
    expect(result.delivered).toBe(true);
    expect(chats[0]!.text.startsWith("⚙️ cron boom (exit 3)")).toBe(true);
    expect(chats[0]!.text).toContain("before");
    const state = readCronState(db, "boom");
    expect(state?.lastStatus).toBe("error");
    expect(state?.lastExitCode).toBe(3);
    expect(state?.lastError).toBe("script exited with code 3");
    expect(state?.lastOutput).toBe("before");
  });

  test("timeout kills the process group and reports an error", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    let factoryCalls = 0;
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "slow", intervalSec: 60, scriptCommand: "sleep 30 & echo $!; wait" }],
      runnerFactory: () => {
        factoryCalls += 1;
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: () => undefined },
      cwd,
      scriptTimeoutMs: 300,
    });
    const started = Date.now();
    const result = await scheduler.tickJob("slow");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.status).toBe("error");
    expect(result.error).toContain("timed out");
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("[script timed out after 300 ms]");
    expect(factoryCalls).toBe(0);

    // The whole process group died: the printed background pid no longer exists.
    const pid = Number.parseInt(/^\d+/m.exec(result.output ?? "")?.[0] ?? "0", 10);
    expect(pid).toBeGreaterThan(0);
    await pollUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  });

  test("output tail is bounded and redacted", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [
        {
          id: "noisy",
          intervalSec: 60,
          scriptCommand: "awk 'BEGIN { for (i = 0; i < 30000; i++) printf \"x\" }'; echo; echo token=s3cr3t-value",
        },
        {
          // Secret straddles the 20 000-char cut of the RAW output (30 + 18 +
          // 19 990 = 20 038 chars, cut at 38): redact-then-tail keeps the
          // marker and no fragment; tail-then-redact would leak `cr3t-value`.
          id: "straddle",
          intervalSec: 60,
          scriptCommand:
            "awk 'BEGIN { for (i = 0; i < 30; i++) printf \"x\"; printf \"token=s3cr3t-value\"; for (i = 0; i < 19990; i++) printf \"x\" }'",
        },
      ],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      secrets: ["s3cr3t-value"],
      cwd,
    });
    const result = await scheduler.tickJob("noisy");
    const output = result.output ?? "";
    expect(output.length).toBeLessThanOrEqual(20_000 + 100);
    expect(output.startsWith("… [truncated ")).toBe(true);
    expect(output).not.toContain("s3cr3t-value");
    expect(output).toContain(REDACTED);
    expect(readCronState(db, "noisy")?.lastOutput).not.toContain("s3cr3t-value");
    expect(chats[0]!.text).not.toContain("s3cr3t-value");

    const straddle = await scheduler.tickJob("straddle");
    const straddled = straddle.output ?? "";
    // Raw 20 038 chars; redaction swaps the 12-char secret for the marker, then
    // the tail drops everything before the marker: the marker opens the tail.
    const dropped = 30 + "token=".length + REDACTED.length + 19_990 - 20_000;
    expect(straddled.startsWith(`… [truncated ${dropped} chars]\n${REDACTED}`)).toBe(true);
    for (const fragment of ["s3cr3t", "cr3t", "3t-value"]) {
      expect(straddled).not.toContain(fragment);
    }
    expect(readCronState(db, "straddle")?.lastOutput).not.toContain("cr3t");
  });

  test("MEDIA: lines are never honoured", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "media", intervalSec: 60, scriptCommand: "echo MEDIA:/etc/hosts" }],
      runnerFactory: (): never => {
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });
    const result = await scheduler.tickJob("media");
    expect(result.delivered).toBe(true);
    expect(chats[0]!.text).toContain("MEDIA:/etc/hosts");
    expect(chats[0]!.options).toBeUndefined();
  });

  test("paused job is skipped", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const chats: ChatCall[] = [];
    let factoryCalls = 0;
    const scheduler = new CronScheduler({
      db,
      jobs: [{ id: "resting", intervalSec: 1, scriptCommand: "echo nope", paused: true }],
      runnerFactory: () => {
        factoryCalls += 1;
        throw new Error("runnerFactory must never be called");
      },
      chat: { postSystemMessage: (text, options) => void chats.push({ text, options }) },
      cwd,
    });
    const result = await scheduler.tickJob("resting");
    expect(result).toEqual({ jobId: "resting", status: "skipped", ranAcp: false, lastRunAt: 0, nextRunAt: null });
    expect(chats).toHaveLength(0);
    expect(factoryCalls).toBe(0);

    scheduler.start();
    await sleep(1200);
    await scheduler.stop();
    expect(chats).toHaveLength(0);
    expect(scheduler.listJobs().map((entry) => entry.job.id)).toContain("resting");
    expect(readCronState(db, "resting")?.nextRunAt).toBeNull();
  });

  test("script job never creates a runner", async () => {
    const cwd = tempHome();
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    let factoryCalls = 0;
    // The prompt job sits in the same scheduler on purpose: dispatch is per
    // job, so ticking only the script job must leave the factory untouched.
    const scheduler = new CronScheduler({
      db,
      jobs: [
        { id: "script", intervalSec: 60, scriptCommand: "echo hi" },
        { id: "prompt", intervalSec: 60, prompt: "say hi" },
      ],
      runnerFactory: () => {
        factoryCalls += 1;
        throw new Error("runnerFactory must never be called for the script job");
      },
      chat: { postSystemMessage: () => undefined },
      cwd,
    });
    expect(scheduler.listJobs().map((entry) => entry.job.id).sort()).toEqual(["prompt", "script"]);
    const result = await scheduler.tickJob("script");
    expect(result.status).toBe("ok");
    expect(result.ranAcp).toBe(false);
    expect(factoryCalls).toBe(0);
  });
});
