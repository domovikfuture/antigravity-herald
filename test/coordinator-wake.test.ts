import { describe, expect, test } from "bun:test";
import type { HubWakeEvent } from "../src/config";
import { CoordinatorWakeController, formatCoordinatorWakePrompt } from "../src/hub/wake";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("CoordinatorWakeController", () => {
  test("triggers on subscribed events, ignores unsubscribed events, and redacts secrets", async () => {
    const enqueued: Array<{ prompt: string; reason?: string }> = [];
    const secret = "wake-secret-value-9f2a7";
    let wakeOn: HubWakeEvent[] = ["task_failed", "wave_finished"];

    const controller = new CoordinatorWakeController({
      getWakeOn: () => wakeOn,
      getSecrets: () => [secret],
      enqueueTurn: (prompt, opts) => {
        enqueued.push({ prompt, reason: opts?.reason });
        return { ok: true };
      },
      coalesceMs: 15,
      cooldownMs: 0,
      maxConsecutiveWakes: 3,
    });

    // Unsubscribed `task_blocked` is ignored.
    expect(
      controller.notify({
        kind: "task_blocked",
        taskId: "t_blk1",
        projectSlug: "demo",
        title: "Need answer",
        question: "Which env?",
      }),
    ).toBe(false);

    // Subscribed `task_failed` fires after coalesceMs with redacted error.
    expect(
      controller.notify({
        kind: "task_failed",
        taskId: "t_fail1",
        projectSlug: "demo",
        title: "Run tests",
        errorText: `failed with token ${secret}`,
      }),
    ).toBe(true);

    await sleep(40);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.reason).toBe("wakeOn:task_failed");
    expect(enqueued[0]!.prompt).toContain("[System event — autonomous coordinator wake, not a human message]");
    expect(enqueued[0]!.prompt).toContain("t_fail1");
    expect(enqueued[0]!.prompt).toContain("[REDACTED]");
    expect(enqueued[0]!.prompt).not.toContain(secret);

    // Dynamically enabling `task_blocked` takes effect immediately.
    wakeOn = ["task_blocked"];
    expect(
      controller.notify({
        kind: "task_blocked",
        taskId: "t_blk2",
        projectSlug: "demo",
        title: "Clarify spec",
        question: "Use v1 or v2?",
      }),
    ).toBe(true);
    await sleep(40);
    expect(enqueued).toHaveLength(2);
    expect(enqueued[1]!.prompt).toContain("Task blocked: t_blk2");
    expect(enqueued[1]!.prompt).toContain("Use v1 or v2?");

    controller.stop();
  });

  test("coalesces bursts of multiple failures and wave_finished into a single wake turn", async () => {
    const enqueued: string[] = [];
    const controller = new CoordinatorWakeController({
      getWakeOn: () => ["task_failed", "wave_finished"],
      getSecrets: () => [],
      enqueueTurn: (prompt) => {
        enqueued.push(prompt);
        return { ok: true };
      },
      coalesceMs: 30,
      cooldownMs: 0,
      maxConsecutiveWakes: 3,
    });

    controller.notify({
      kind: "task_failed",
      taskId: "t_1",
      projectSlug: "app",
      title: "Build UI",
      errorText: "tsc failed",
      waveId: "w_1",
    });
    controller.notify({
      kind: "task_failed",
      taskId: "t_2",
      projectSlug: "app",
      title: "Run lint",
      errorText: "eslint error",
      waveId: "w_1",
    });
    // Duplicate taskId updates in place rather than duplicating the bullet.
    controller.notify({
      kind: "task_failed",
      taskId: "t_2",
      projectSlug: "app",
      title: "Run lint",
      errorText: "eslint error (final)",
      waveId: "w_1",
    });
    controller.notify({
      kind: "wave_finished",
      waveId: "w_1",
      counts: { done: 1, failed: 2, cancelled: 0, total: 3 },
    });

    expect(controller.state.pendingCount).toBe(3);
    await sleep(60);

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toContain("t_1");
    expect(enqueued[0]).toContain("t_2");
    expect(enqueued[0]).toContain("eslint error (final)");
    expect(enqueued[0]).not.toContain("— error: eslint error\n");
    expect(enqueued[0]).toContain("Wave finished: w_1 (1 done, 2 failed, 0 cancelled, total 3)");

    controller.stop();
  });

  test("caps consecutive autonomous wakes without human input and resets after onHumanInput()", async () => {
    const enqueued: string[] = [];
    const suppressed: string[] = [];
    const controller = new CoordinatorWakeController({
      getWakeOn: () => ["task_failed"],
      getSecrets: () => [],
      enqueueTurn: (prompt) => {
        enqueued.push(prompt);
        return { ok: true };
      },
      onSuppressed: (msg) => suppressed.push(msg),
      coalesceMs: 10,
      cooldownMs: 0,
      maxConsecutiveWakes: 2,
    });

    // Wake 1
    expect(controller.notify({ kind: "task_failed", taskId: "t_1", projectSlug: "p", title: "One" })).toBe(true);
    await sleep(30);
    expect(enqueued).toHaveLength(1);
    expect(controller.state.consecutiveWakes).toBe(1);

    // Wake 2 (hits cap = 2)
    expect(controller.notify({ kind: "task_failed", taskId: "t_2", projectSlug: "p", title: "Two" })).toBe(true);
    await sleep(30);
    expect(enqueued).toHaveLength(2);
    expect(controller.state.consecutiveWakes).toBe(2);

    // Wake 3 & 4 -> suppressed; onSuppressed fires only once per suppression epoch.
    expect(controller.notify({ kind: "task_failed", taskId: "t_3", projectSlug: "p", title: "Three" })).toBe(false);
    expect(controller.notify({ kind: "task_failed", taskId: "t_4", projectSlug: "p", title: "Four" })).toBe(false);
    await sleep(30);
    expect(enqueued).toHaveLength(2);
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]).toContain("paused after 2 consecutive wake(s)");

    // Human speaks -> counter resets -> next failure wakes again!
    controller.onHumanInput();
    expect(controller.state.consecutiveWakes).toBe(0);
    expect(controller.notify({ kind: "task_failed", taskId: "t_5", projectSlug: "p", title: "Five" })).toBe(true);
    await sleep(30);
    expect(enqueued).toHaveLength(3);
    expect(enqueued[2]).toContain("t_5");

    controller.stop();
  });

  test("never wakes on purely cancelled waves, during cooldown, or after stop()", async () => {
    const enqueued: string[] = [];
    const controller = new CoordinatorWakeController({
      getWakeOn: () => ["task_failed", "wave_finished"],
      getSecrets: () => [],
      enqueueTurn: (prompt) => {
        enqueued.push(prompt);
        return { ok: true };
      },
      coalesceMs: 10,
      cooldownMs: 80,
      maxConsecutiveWakes: 3,
    });

    // Purely cancelled wave is ignored.
    expect(
      controller.notify({
        kind: "wave_finished",
        waveId: "w_cancelled",
        counts: { done: 0, failed: 0, cancelled: 3, total: 3 },
      }),
    ).toBe(false);

    // First wake fires after coalesceMs.
    controller.notify({ kind: "task_failed", taskId: "t_a", projectSlug: "p", title: "A" });
    await sleep(30);
    expect(enqueued).toHaveLength(1);

    // Second failure during cooldown is held until cooldown expires.
    controller.notify({ kind: "task_failed", taskId: "t_b", projectSlug: "p", title: "B" });
    await sleep(25);
    expect(enqueued).toHaveLength(1); // still waiting on cooldown

    // Calling stop() cancels the pending timer cleanly.
    controller.stop();
    await sleep(100);
    expect(enqueued).toHaveLength(1);
    expect(controller.notify({ kind: "task_failed", taskId: "t_c", projectSlug: "p", title: "C" })).toBe(false);
  });

  test("defers when hub already has a pending system wake turn and re-checks wakeOn on flush", async () => {
    let busy = true;
    let wakeOn: HubWakeEvent[] = ["task_failed"];
    const enqueued: string[] = [];

    const controller = new CoordinatorWakeController({
      getWakeOn: () => wakeOn,
      getSecrets: () => [],
      enqueueTurn: (prompt) => {
        enqueued.push(prompt);
        return { ok: true };
      },
      isHubBusyWithSystemWake: () => busy,
      coalesceMs: 15,
      cooldownMs: 0,
    });

    controller.notify({ kind: "task_failed", taskId: "t_busy", projectSlug: "p", title: "Busy test" });
    await sleep(40);
    expect(enqueued).toHaveLength(0);

    // Once hub finishes its in-flight system wake, buffered event flushes.
    busy = false;
    await sleep(80);
    expect(enqueued).toHaveLength(1);

    // If wakeOn is emptied while buffered, flush drops it cleanly.
    controller.notify({ kind: "task_failed", taskId: "t_drop", projectSlug: "p", title: "Drop test" });
    wakeOn = [];
    await sleep(40);
    expect(enqueued).toHaveLength(1);

    controller.stop();
  });

  test("formatCoordinatorWakePrompt bounds long lists cleanly", () => {
    const events = Array.from({ length: 15 }, (_, i) => ({
      kind: "task_failed" as const,
      taskId: `t_${i}`,
      projectSlug: "p",
      title: `Task ${i}`,
    }));
    const text = formatCoordinatorWakePrompt(events, []);
    expect(text).toContain("t_0");
    expect(text).toContain("t_11");
    expect(text).not.toContain("t_12");
    expect(text).toContain("(+3 more event(s))");
  });

  test("wakes on standalone task_done with redacted details, ignores wave members, and respects wakeOn subscription", async () => {
    const secret = "done-secret-token-77c1";
    const enqueued: Array<{ prompt: string; reason?: string }> = [];
    let wakeOn: HubWakeEvent[] = ["task_done", "task_failed", "wave_finished"];

    const controller = new CoordinatorWakeController({
      getWakeOn: () => wakeOn,
      getSecrets: () => [secret],
      enqueueTurn: (prompt, opts) => {
        enqueued.push({ prompt, reason: opts?.reason });
        return { ok: true };
      },
      coalesceMs: 15,
      cooldownMs: 0,
      maxConsecutiveWakes: 3,
    });

    // Wave-member task_done is ignored so wave_finished handles the wave cleanly.
    expect(
      controller.notify({
        kind: "task_done",
        taskId: "t_wave_member",
        projectSlug: "demo",
        title: "Wave card 1",
        summary: "Merged card 1",
        waveId: "w_1",
      }),
    ).toBe(false);

    // Standalone task_done (waveId: null) triggers wakeOn:task_done and redacts secrets.
    expect(
      controller.notify({
        kind: "task_done",
        taskId: "t_solo",
        projectSlug: "herald",
        title: "Add task_done wake",
        summary: `Landed commit with key ${secret}`,
        branchName: `herald/t_solo-${secret}`,
        prUrl: "https://github.com/example/repo/pull/99",
        waveId: null,
      }),
    ).toBe(true);

    await sleep(40);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.reason).toBe("wakeOn:task_done");
    expect(enqueued[0]!.prompt).toContain("Task done: t_solo");
    expect(enqueued[0]!.prompt).toContain("herald, branch herald/t_solo-[REDACTED], PR https://github.com/example/repo/pull/99");
    expect(enqueued[0]!.prompt).toContain('"Add task_done wake" — summary: Landed commit with key [REDACTED]');
    expect(enqueued[0]!.prompt).not.toContain(secret);

    // Omitting task_done suppresses standalone task_done wakes.
    wakeOn = ["task_failed", "wave_finished"];
    expect(
      controller.notify({
        kind: "task_done",
        taskId: "t_suppressed",
        projectSlug: "herald",
        title: "Suppressed done",
        waveId: null,
      }),
    ).toBe(false);

    // Empty wakeOn also suppresses task_done wakes.
    wakeOn = [];
    expect(
      controller.notify({
        kind: "task_done",
        taskId: "t_disabled",
        projectSlug: "herald",
        title: "Disabled done",
        waveId: null,
      }),
    ).toBe(false);

    await sleep(40);
    expect(enqueued).toHaveLength(1);

    controller.stop();
  });
});
