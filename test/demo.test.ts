import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDemoServer } from "../src/demo";
import { runCli, type CliIO } from "../src/cli";

function makeCliIO(cwd: string): CliIO & { out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  return {
    stdin: {} as unknown as NodeJS.ReadableStream,
    stdout: { write: (chunk: string) => { stdout += chunk; } } as unknown as NodeJS.WriteStream,
    stderr: { write: (chunk: string) => { stderr += chunk; } } as unknown as NodeJS.WriteStream,
    env: {},
    cwd,
    out: () => stdout,
    err: () => stderr,
  };
}

describe("startDemoServer (v0.8.0)", () => {
  test("serves realistic offline demo state and cleans up its temp directory on close()", async () => {
    const demo = await startDemoServer();
    try {
      const auth = { authorization: `Bearer ${demo.token}` };
      const statusRes = await fetch(`${demo.baseUrl}api/status`, { headers: auth });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as { profile: string; counts: { blocked: number; waiting_approval: number } };
      expect(status.profile).toBe("demo");
      expect(status.counts.blocked).toBe(1);
      expect(status.counts.waiting_approval).toBe(1);

      const tasksRes = await fetch(`${demo.baseUrl}api/tasks`, { headers: auth });
      expect(tasksRes.status).toBe(200);
      const tasks = ((await tasksRes.json()) as { tasks: Array<{ id: string; title: string; waveId: string | null }> }).tasks;
      expect(tasks.length).toBe(5);
      expect(tasks.filter((t) => t.waveId === "wave-auth").length).toBe(2);

      // Regression ISSUE-006: schemaTask has 2 judge attempts and must report judgeRounds === 2.
      const schemaTask = tasks.find((t) => t.title.includes("PKCE token exchange"));
      expect(schemaTask).toBeDefined();
      const schemaDetailRes = await fetch(`${demo.baseUrl}api/tasks/${schemaTask!.id}`, { headers: auth });
      expect(schemaDetailRes.status).toBe(200);
      const schemaDetail = (await schemaDetailRes.json()) as { metrics: { judgeRounds: number } };
      expect(schemaDetail.metrics.judgeRounds).toBe(2);

      const wavesRes = await fetch(`${demo.baseUrl}api/waves`, { headers: auth });
      expect(wavesRes.status).toBe(200);
      const waves = ((await wavesRes.json()) as { waves: Array<{ waveId: string }> }).waves;
      expect(waves.some((w) => w.waveId === "wave-auth")).toBe(true);

      const cfgRes = await fetch(`${demo.baseUrl}api/config`, { headers: auth });
      expect(cfgRes.status).toBe(200);

      const updCheckRes = await fetch(`${demo.baseUrl}api/update-check`, {
        method: "POST",
        headers: auth,
      });
      expect(updCheckRes.status).toBe(200);
      const updCheck = (await updCheckRes.json()) as { ok: boolean; update: { updateAvailable: boolean; current: string } };
      expect(updCheck.ok).toBe(true);
      expect(updCheck.update.updateAvailable).toBe(false);

      const analyticsRes = await fetch(`${demo.baseUrl}api/analytics?days=7`, { headers: auth });
      expect(analyticsRes.status).toBe(200);
      const analytics = (await analyticsRes.json()) as { totals: { done: number; prCount: number }; judge: { totalTasksJudged: number } };
      expect(analytics.totals.done).toBeGreaterThanOrEqual(1);
      expect(analytics.totals.prCount).toBeGreaterThanOrEqual(1);
      expect(analytics.judge.totalTasksJudged).toBeGreaterThanOrEqual(1);

      const wtRes = await fetch(`${demo.baseUrl}api/worktrees`, { headers: auth });
      expect(wtRes.status).toBe(200);
      const wt = (await wtRes.json()) as { worktrees: Array<{ eligible: boolean }> };
      expect(wt.worktrees.length).toBeGreaterThanOrEqual(1);

      // Interactive worktrees prune removes the demo worktree cleanly.
      const pruneRes = await fetch(`${demo.baseUrl}api/worktrees/prune`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      expect(pruneRes.status).toBe(200);
      const pruneBody = (await pruneRes.json()) as { pruned: unknown[] };
      expect(pruneBody.pruned.length).toBe(1);
      const wtAfter = (await (await fetch(`${demo.baseUrl}api/worktrees`, { headers: auth })).json()) as { worktrees: unknown[] };
      expect(wtAfter.worktrees.length).toBe(0);

      // Interactive approval resolves once, completes the task with a PR URL, and cannot loop infinitely.
      const appRes1 = await fetch(`${demo.baseUrl}api/approvals/ap_demo_push`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ allow: true, scope: "once" }),
      });
      expect(appRes1.status).toBe(200);
      const appBody1 = (await appRes1.json()) as { ok: boolean };
      expect(appBody1.ok).toBe(true);

      const appRes2 = await fetch(`${demo.baseUrl}api/approvals/ap_demo_push`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ allow: true, scope: "once" }),
      });
      const appBody2 = (await appRes2.json()) as { ok: boolean };
      expect(appBody2.ok).toBe(false);

      const statusAfter = (await (await fetch(`${demo.baseUrl}api/status`, { headers: auth })).json()) as {
        counts: { waiting_approval: number };
      };
      expect(statusAfter.counts.waiting_approval).toBe(0);

      const tasksAfter = ((await (await fetch(`${demo.baseUrl}api/tasks`, { headers: auth })).json()) as {
        tasks: Array<{ title: string; status: string; prUrl: string | null }>;
      }).tasks;
      const tagTask = tasksAfter.find((t) => t.title.includes("staging release tag"));
      expect(tagTask?.status).toBe("done");
      expect(tagTask?.prUrl).toContain("github.com/example/api-server/pull/");
    } finally {
      await demo.close();
    }
    expect(existsSync(demo.homeDir)).toBe(false);
  });
});

describe("quickstart, doctor --fix, and uninstall (v0.8.0)", () => {
  test("quickstart initializes home, detects repo setup, and uninstall guards --purge without --yes", async () => {
    const root = mkdtempSync(join(tmpdir(), "herald-qs-"));
    const repoDir = join(root, "my-app");
    const homeDir = join(root, "hub-home");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "bun.lock"), "");
    writeFileSync(join(repoDir, ".env.local"), "DUMMY=1\n");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "my-app", scripts: { test: "bun test" } }));

    try {
      const qsIo = makeCliIO(repoDir);
      const qsCode = await runCli(["--home", homeDir, "quickstart", "--project-path", repoDir, "--no-service", "--no-open"], qsIo);
      expect(qsCode).toBe(0);
      expect(qsIo.out()).toContain("Quickstart complete:");
      expect(qsIo.out()).toContain("bun install --frozen-lockfile");
      expect(existsSync(join(homeDir, "config.json"))).toBe(true);
      expect(existsSync(join(homeDir, "projects", "my-app", "memory.md"))).toBe(true);

      const purgeGuardIo = makeCliIO(repoDir);
      purgeGuardIo.runLaunchctl = async () => ({ code: 0, stdout: "", stderr: "" });
      const guardCode = await runCli(["--home", homeDir, "uninstall", "--purge"], purgeGuardIo);
      expect(guardCode).toBe(1);
      expect(purgeGuardIo.err()).toContain("--yes");
      expect(existsSync(homeDir)).toBe(true);

      const purgeOkIo = makeCliIO(repoDir);
      purgeOkIo.runLaunchctl = async () => ({ code: 0, stdout: "", stderr: "" });
      const purgeCode = await runCli(["--home", homeDir, "uninstall", "--purge", "--yes"], purgeOkIo);
      expect(purgeCode).toBe(0);
      expect(existsSync(homeDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
