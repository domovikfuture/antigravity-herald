import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSafeAcpEnv } from "../src/acp/env";
import { AcpError, AgyAcpRunner, DEFAULT_MODEL_APPLY_RETRY_DELAYS_MS } from "../src/acp/runner";
import { appConfigSchema, DEFAULT_ACP_COMMAND, loadConfig, type GuardrailsConfig } from "../src/config";
import { runDoctor, type DoctorOptions } from "../src/doctor";
import { CLI_VERSION } from "../src/version";

const baseGuardrails: GuardrailsConfig = appConfigSchema.parse({}).guardrails;

const tempDirs: string[] = [];
const runners: AgyAcpRunner[] = [];

function makeTempDir(prefix = "herald-acp-backend-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runners.length > 0) {
    await runners.pop()!.close();
  }
});

afterAll(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeMockBackend(
  dir: string,
  filename: string,
  opts: {
    mode: "no-config" | "models-method-not-found" | "models-unknown-model" | "config-unknown-model";
    captureFile?: string;
  },
): string {
  const scriptPath = join(dir, filename);
  const captureLine = opts.captureFile
    ? `writeFileSync(${JSON.stringify(opts.captureFile)}, JSON.stringify(msg.params));`
    : "";
  const source = `
import { writeFileSync } from "node:fs";
import readline from "node:readline";

const mode = ${JSON.stringify(opts.mode)};
let capturedInit = false;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return; // notification

  if (msg.method === "initialize") {
    if (!capturedInit) {
      capturedInit = true;
      ${captureLine}
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-non-agy", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (mode === "no-config") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "non-agy-1" } });
      return;
    }
    if (mode === "models-method-not-found" || mode === "models-unknown-model") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "non-agy-1",
          models: { availableModels: [{ modelId: "custom-a", name: "Custom A" }], currentModelId: "custom-a" },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "non-agy-1",
        models: { availableModels: [{ modelId: "custom-a", name: "Custom A" }], currentModelId: "custom-a" },
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "custom-a", options: [{ value: "custom-a", name: "custom-a" }] },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    if (mode === "no-config") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        models: { availableModels: [{ modelId: "custom-a", name: "Custom A" }], currentModelId: "custom-a" },
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (mode === "no-config" || mode === "models-method-not-found") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found: session/set_config_option" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: "Unknown model ID: " + String(msg.params?.value) },
    });
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + String(msg.method) } });
});
`;
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

describe("acp.command config schema", () => {
  test("defaults to DEFAULT_ACP_COMMAND", () => {
    expect([...DEFAULT_ACP_COMMAND]).toEqual(["agy", "acp", "--stdio"]);
    const parsed = appConfigSchema.parse({});
    expect(parsed.acp.command).toEqual(["agy", "acp", "--stdio"]);
  });

  test("accepts custom command and exposes it via loadConfig", () => {
    const dir = makeTempDir();
    const custom = ["/usr/local/bin/custom-acp", "--stdio", "--profile", "dev"];
    writeFileSync(join(dir, "config.json"), JSON.stringify({ acp: { command: custom } }), "utf8");
    const loaded = loadConfig(dir);
    expect(loaded.config.acp.command).toEqual(custom);
  });

  test("rejects --dangerously-skip-permissions (plain, padded, repeated, =true, shell-wrapper)", () => {
    const cases = [
      ["agy", "acp", "--dangerously-skip-permissions"],
      ["agy", "  --dangerously-skip-permissions  ", "--stdio"],
      ["custom", "--stdio", "--dangerously-skip-permissions", "--dangerously-skip-permissions"],
      ["agy", "acp", "--dangerously-skip-permissions=true"],
      ["sh", "-c", "agy --dangerously-skip-permissions"],
    ];
    for (const command of cases) {
      const result = appConfigSchema.safeParse({ acp: { command } });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.message.includes("--dangerously-skip-permissions"))).toBe(true);
      }
    }
  });

  test("rejects empty command array or empty string elements", () => {
    expect(appConfigSchema.safeParse({ acp: { command: [] } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ acp: { command: ["agy", ""] } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ acp: { command: [""] } }).success).toBe(false);
  });
});

describe("AgyAcpRunner non-agy ACP compatibility", () => {
  test("sends CLI_VERSION as default clientInfo.version", async () => {
    const dir = makeTempDir();
    const captureFile = join(dir, "init.json");
    const script = writeMockBackend(dir, "init-mock.ts", { mode: "no-config", captureFile });
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      cwd: dir,
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);
    await runner.startSession({ cwd: dir });
    const init = JSON.parse(await Bun.file(captureFile).text()) as { clientInfo: { name: string; version: string } };
    expect(init.clientInfo).toEqual({ name: "herald", version: CLI_VERSION });
  }, 20_000);

  test("warns (redacted) instead of throwing when backend omits configOptions and models", async () => {
    const dir = makeTempDir();
    const script = writeMockBackend(dir, "no-config.ts", { mode: "no-config" });
    const warnings: string[] = [];
    const secret = "mock-model-secret-value";
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      cwd: dir,
      model: `model-${secret}`,
      secretValues: [secret],
      env: buildSafeAcpEnv(),
      onWarning: (msg) => warnings.push(msg),
    });
    runners.push(runner);

    const started = await runner.startSession({ cwd: dir });
    expect(started.sessionId).toBe("non-agy-1");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[REDACTED]");
    expect(warnings[0]).not.toContain(secret);

    const loaded = await runner.loadSession(started.sessionId, dir);
    expect(loaded.sessionId).toBe("non-agy-1");
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).not.toContain(secret);
  }, 20_000);

  test("warns instead of throwing when models are advertised but session/set_config_option returns method not found", async () => {
    const dir = makeTempDir();
    const script = writeMockBackend(dir, "method-not-found.ts", { mode: "models-method-not-found" });
    const warnings: string[] = [];
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      cwd: dir,
      model: "custom-a",
      env: buildSafeAcpEnv(),
      onWarning: (msg) => warnings.push(msg),
    });
    runners.push(runner);

    const started = await runner.startSession({ cwd: dir });
    expect(started.sessionId).toBe("non-agy-1");
    expect(warnings.some((w) => w.includes("session/set_config_option"))).toBe(true);

    const setRes = await runner.setModel(started.sessionId, "custom-a");
    expect(setRes.applied).toBe(false);
    expect(setRes.reason).toContain("session/set_config_option");
  }, 20_000);

  test("setModel returns { applied: false } when backend omits configOptions/models or advertises empty {}", async () => {
    const dir = makeTempDir();
    const emptyConfigScript = join(dir, "empty-config.ts");
    writeFileSync(
      emptyConfigScript,
      `
import readline from "node:readline";
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "empty", version: "1" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "empty-1", configOptions: {} } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "should not be called" } });
});
`,
      "utf8",
    );
    const warnings: string[] = [];
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", emptyConfigScript],
      guardrails: baseGuardrails,
      cwd: dir,
      env: buildSafeAcpEnv(),
      onWarning: (msg) => warnings.push(msg),
    });
    runners.push(runner);
    const started = await runner.startSession({ cwd: dir });
    const res = await runner.setModel(started.sessionId, "some-model");
    expect(res.applied).toBe(false);
    expect(res.reason).toContain("did not advertise configOptions or models");
    expect(warnings).toHaveLength(1);
  }, 20_000);

  test("still throws when configOptions are advertised and agent rejects unknown model", async () => {
    const dir = makeTempDir();
    const script = writeMockBackend(dir, "config-unknown.ts", { mode: "config-unknown-model" });
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      cwd: dir,
      model: "bad-model",
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);

    let caught: unknown;
    try {
      await runner.startSession({ cwd: dir });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32602);
    expect((caught as AcpError).message).toContain("Unknown model ID");
  }, 20_000);

  test("still throws when models are advertised and agent rejects unknown model", async () => {
    const dir = makeTempDir();
    const script = writeMockBackend(dir, "models-unknown.ts", { mode: "models-unknown-model" });
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", script],
      guardrails: baseGuardrails,
      cwd: dir,
      model: "bad-model",
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);

    let caught: unknown;
    try {
      await runner.startSession({ cwd: dir });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpError);
    expect((caught as AcpError).code).toBe(-32602);
    expect((caught as AcpError).message).toContain("Unknown model ID");
  }, 20_000);
});

describe("runDoctor custom acp.command", () => {
  function baseDoctorOptions(homeDir: string, overrides: Partial<DoctorOptions> = {}): DoctorOptions {
    return {
      homeDir,
      env: { PATH: "/usr/bin:/bin", HOME: homeDir },
      platform: "darwin",
      bunVersion: "1.4.0",
      node24BinDir: "/usr/local/bin",
      locateAgy: () => "/usr/local/bin/agy",
      readLaunchdState: async () => ({
        installed: true,
        loaded: true,
        running: true,
        pid: 1234,
        lastExitCode: null,
        plistPath: join(homeDir, "test.plist"),
        print: { code: 0, stdout: "", stderr: "" },
      }),
      ...overrides,
    };
  }

  test("validates custom absolute-path ACP binary and passes acp.command to handshake", async () => {
    const home = makeTempDir("herald-doctor-acp-");
    const customBin = join(home, "custom-acp-agent");
    writeFileSync(customBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(customBin, 0o755);
    const projectDir = makeTempDir("herald-doctor-proj-");
    const command = [customBin, "--stdio"];
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        acp: { command },
        projects: [{ slug: "demo", paths: [projectDir] }],
      }),
      "utf8",
    );

    let seenCommand: string[] | undefined;
    const result = await runDoctor(
      baseDoctorOptions(home, {
        runAcpHandshake: async (opts) => {
          seenCommand = opts.command;
          return { ok: true, loadSession: true };
        },
      }),
    );
    const binCheck = result.checks.find((c) => c.id === "agy-binary")!;
    const acpCheck = result.checks.find((c) => c.id === "agy-acp")!;
    expect(binCheck.status).toBe("ok");
    expect(binCheck.label).toContain(customBin);
    expect(binCheck.summary).toContain(customBin);
    expect(acpCheck.status).toBe("ok");
    expect(acpCheck.summary).toContain(customBin);
    expect(seenCommand).toEqual(command);
  });

  test("fails cleanly when custom absolute-path ACP binary is missing", async () => {
    const home = makeTempDir("herald-doctor-acp-missing-");
    const missingBin = join(home, "does-not-exist-acp");
    const projectDir = makeTempDir("herald-doctor-proj-");
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        acp: { command: [missingBin, "--stdio"] },
        projects: [{ slug: "demo", paths: [projectDir] }],
      }),
      "utf8",
    );

    let handshakeCalled = false;
    const result = await runDoctor(
      baseDoctorOptions(home, {
        runAcpHandshake: async () => {
          handshakeCalled = true;
          return { ok: true };
        },
      }),
    );
    const binCheck = result.checks.find((c) => c.id === "agy-binary")!;
    const acpCheck = result.checks.find((c) => c.id === "agy-acp")!;
    expect(binCheck.status).toBe("fail");
    expect(binCheck.label).toContain(missingBin);
    expect(binCheck.summary).toContain(missingBin);
    expect(acpCheck.status).toBe("skip");
    expect(handshakeCalled).toBe(false);
  });

  test("retries transient cold-start Unknown model ID when model is advertised, fails fast on unadvertised typo", async () => {
    expect([...DEFAULT_MODEL_APPLY_RETRY_DELAYS_MS]).toEqual([1_500, 3_000, 5_000, 8_000]);

    const dir = makeTempDir("herald-cold-model-");
    const transientScript = join(dir, "transient-model.ts");
    const transientAttemptsFile = join(dir, "transient-attempts.txt");
    const typoAttemptsFile = join(dir, "typo-attempts.txt");
    writeFileSync(
      transientScript,
      `
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const attemptsFile = process.argv[2];
const failUntil = Number(process.argv[3] ?? "1");
let modelAttempts = 0;
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "cold-agy", version: "1.6.5" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "cold-1",
        configOptions: [
          { id: "model", category: "model", options: [{ value: "gemini-helium", name: "Gemini Helium" }] },
          { id: "thought_level", category: "thought_level", options: [{ value: "medium", name: "Medium" }] },
        ],
        models: { availableModels: [{ modelId: "gemini-helium-medium" }] },
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      modelAttempts += 1;
      if (attemptsFile) writeFileSync(attemptsFile, String(modelAttempts), "utf8");
      if (modelAttempts <= failUntil && msg.params?.value === "gemini-helium") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model ID: gemini-helium" } });
        return;
      }
      if (msg.params?.value !== "gemini-helium") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model ID: " + msg.params?.value } });
        return;
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", currentValue: msg.params?.value }] } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`,
      "utf8",
    );

    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", transientScript, transientAttemptsFile, "3"],
      guardrails: baseGuardrails,
      cwd: dir,
      model: "gemini-helium-medium",
      modelApplyRetryDelaysMs: [5, 10, 15, 20],
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);
    const started = await runner.startSession({ cwd: dir });
    expect(started.sessionId).toBe("cold-1");
    expect(await Bun.file(transientAttemptsFile).text()).toBe("4");

    // Unadvertised typo fails immediately without waiting for retry delays
    const typoRunner = new AgyAcpRunner({
      command: [process.execPath, "run", transientScript, typoAttemptsFile, "0"],
      guardrails: baseGuardrails,
      cwd: dir,
      model: "totally-missing-model-low",
      modelApplyRetryDelaysMs: [5_000, 5_000, 5_000, 5_000],
      env: buildSafeAcpEnv(),
    });
    runners.push(typoRunner);
    const t0 = Date.now();
    await expect(typoRunner.startSession({ cwd: dir })).rejects.toThrow(/Unknown model ID/);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(await Bun.file(typoAttemptsFile).text()).toBe("1");
  }, 20_000);

  test("retries transient Authentication required on session/new and fails after exhausting retries", async () => {
    const dir = makeTempDir("herald-cold-auth-");
    const transientAuthScript = join(dir, "transient-auth.ts");
    writeFileSync(
      transientAuthScript,
      `
import readline from "node:readline";
let attempts = 0;
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "cold-auth", version: "1.6.5" } } });
    return;
  }
  if (msg.method === "session/new") {
    attempts += 1;
    if (attempts === 1) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "auth-ok-1" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`,
      "utf8",
    );
    const runner = new AgyAcpRunner({
      command: [process.execPath, "run", transientAuthScript],
      guardrails: baseGuardrails,
      cwd: dir,
      authRetryDelaysMs: [10, 20],
      env: buildSafeAcpEnv(),
    });
    runners.push(runner);
    const started = await runner.startSession({ cwd: dir });
    expect(started.sessionId).toBe("auth-ok-1");

    const alwaysFailScript = join(dir, "always-auth-fail.ts");
    writeFileSync(
      alwaysFailScript,
      `
import readline from "node:readline";
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fail-auth", version: "1.6.5" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`,
      "utf8",
    );
    const failRunner = new AgyAcpRunner({
      command: [process.execPath, "run", alwaysFailScript],
      guardrails: baseGuardrails,
      cwd: dir,
      authRetryDelaysMs: [5, 5],
      env: buildSafeAcpEnv(),
    });
    runners.push(failRunner);
    await expect(failRunner.startSession({ cwd: dir })).rejects.toThrow(/Authentication required/);
  }, 20_000);
});
