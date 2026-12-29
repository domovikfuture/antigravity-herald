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
      const tasks = ((await tasksRes.json()) as { tasks: Array<{ waveId: string | null }> }).tasks;
      expect(tasks.length).toBe(5);
      expect(tasks.filter((t) => t.waveId === "wave-auth").length).toBe(2);

      const wavesRes = await fetch(`${demo.baseUrl}api/waves`, { headers: auth });
      expect(wavesRes.status).toBe(200);
      const waves = ((await wavesRes.json()) as { waves: Array<{ waveId: string }> }).waves;
      expect(waves.some((w) => w.waveId === "wave-auth")).toBe(true);

      const cfgRes = await fetch(`${demo.baseUrl}api/config`, { headers: auth });
      expect(cfgRes.status).toBe(200);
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
