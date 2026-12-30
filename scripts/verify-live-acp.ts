#!/usr/bin/env bun
// Live verification of AgyAcpRunner against the REAL locally installed
// `agy acp --stdio` binary (>= 1.5.30, Node >= 24 on PATH via buildSafeAcpEnv).
//
// Not part of `bun test` (which is fully offline against the mock server);
// run it explicitly:
//
//   bun run scripts/verify-live-acp.ts [--model gemini-4-hydrogen-low] [--with-permission]
//
// It is non-destructive: the agent runs in a fresh temp directory, every
// prompt is read-only (or denied by the guardrails), and nothing outside the
// temp dir is touched. Exit code 0 = every check passed, 1 = at least one
// check failed, 2 = environment problem (agy or Node 24 missing).

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAcpRunner, type AcpTurnEvent } from "../src/acp/runner";
import { buildSafeAcpEnv } from "../src/acp/env";
import type { GuardrailsConfig } from "../src/config";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface Options {
  model: string;
  withPermission: boolean;
  command: string[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = { model: "gemini-4-hydrogen-low", withPermission: false, command: ["agy", "acp", "--stdio"] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model") options.model = argv[++i] ?? options.model;
    else if (arg === "--with-permission") options.withPermission = true;
    else if (arg === "--command") options.command = JSON.parse(argv[++i] ?? "[]") as string[];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: bun run scripts/verify-live-acp.ts [--model <id>] [--with-permission] [--command <json-array>]");
      process.exit(0);
    } else {
      console.error(`error: unknown argument ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// Check harness
// ---------------------------------------------------------------------------

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

const results: CheckResult[] = [];
const observations: string[] = [];

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? "", ms: Date.now() - started });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail, ms: Date.now() - started });
    console.log(`  FAIL ${name} — ${detail}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const GUARDRAILS: GuardrailsConfig = {
  mode: "workspace",
  sandbox: "off",
  autoAllowReadInsideWorkspace: true,
  autoAllowSafeTools: ["read_file", "grep_search", "find_by_name"],
  allowedReadPaths: [],
  allowCommandPatterns: [],
  mcpPolicy: {},
  requireApprovalPatterns: ["git\\s+push.*\\b(main|master)\\b"],
  denyPatterns: ["--no-verify", "git\\s+push\\s+.*--force"],
  supervisor: { timeoutSec: 20 },
};

/** Smallest valid PNG: 1×1 RGBA pixel, used for the image-block probe (spec §3.6). */
const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function pidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function pollUntil(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

function configValue(result: { configOptions?: unknown }, id: string): string | undefined {
  const options = Array.isArray(result.configOptions) ? (result.configOptions as Array<{ id?: string; currentValue?: unknown }>) : [];
  return options.find((option) => option.id === id)?.currentValue as string | undefined;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const env = buildSafeAcpEnv();

  console.log(`herald live ACP verification`);
  console.log(`command: ${options.command.join(" ")}`);
  console.log(`model:   ${options.model}`);
  console.log(`env:     PATH starts with Node ${env.PATH?.split(":")[0] ?? "?"}`);

  // --- environment ---------------------------------------------------------
  let agyVersion = "";
  try {
    agyVersion = execFileSync(options.command[0]!, ["--version"], { env, encoding: "utf8", timeout: 15_000 }).trim();
  } catch (err) {
    console.error(`error: cannot run \`${options.command[0]} --version\`: ${err instanceof Error ? err.message : err}`);
    return 2;
  }
  const versionMatch = /(\d+)\.(\d+)\.(\d+)/.exec(agyVersion);
  const [major, minor, patch] = versionMatch ? versionMatch.slice(1).map(Number) : [0, 0, 0];
  if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch! < 30)))) {
    console.error(`error: agy ${agyVersion || "(unknown)"} is older than the verified 1.5.30`);
    return 2;
  }
  console.log(`agy:     ${agyVersion}\n`);

  const workDir = mkdtempSync(join(tmpdir(), "herald-live-"));
  writeFileSync(join(workDir, "README.md"), "# live probe\n\nTemp workspace for scripts/verify-live-acp.ts\n");
  const runner = new AgyAcpRunner({
    command: options.command,
    env,
    cwd: workDir,
    guardrails: GUARDRAILS,
    workspaceRoot: workDir,
    model: options.model,
    name: "live-verify",
    initializeTimeoutMs: 60_000,
  });

  let exitCode = 0;
  try {
    let sessionId = "";

    await check("initialize + session/new (capabilities, models, configOptions)", async () => {
      const session = await runner.startSession({ cwd: workDir });
      sessionId = session.sessionId;
      assert(session.sessionId.length > 0, "empty sessionId");
      assert(session.loadSessionSupported, "agent did not advertise loadSession");
      assert(session.systemPromptAppendSupported, "agent did not advertise _meta.antigravity.systemPrompt.append");
      const models = session.models as { availableModels?: Array<{ modelId: string }>; currentModelId?: string } | undefined;
      assert(models?.availableModels?.some((entry) => entry.modelId === options.model), `agent does not offer ${options.model}`);
      observations.push(`agent default currentModelId=${models?.currentModelId}`);
      const expectedModel = options.model.replace(/-(low|medium|high|xhigh)$/, "");
      assert(configValue(session, "model") === expectedModel, `configOptions.model is ${configValue(session, "model")}, expected ${expectedModel}`);
      const level = /-(low|medium|high|xhigh)$/.exec(options.model)?.[1];
      if (level) assert(configValue(session, "thought_level") === level, `thought_level is ${configValue(session, "thought_level")}, expected ${level}`);
      assert((session.modes as { currentModeId?: string })?.currentModeId === "default", `currentModeId is ${JSON.stringify(session.modes)}`);
      return `sessionId=${session.sessionId} model=${configValue(session, "model")} thought_level=${configValue(session, "thought_level")}`;
    });

    let sawUsageUpdate = false;
    let sawPromptUsage = false;
    let sawThoughtFreeText = false;
    await check("read-only prompt streams chunks + usage and ends with end_turn", async () => {
      const events: AcpTurnEvent[] = [];
      const result = await runner.sendPrompt(sessionId, "Reply with the exact word OK and nothing else. Do not use any tools.", {
        onEvent: (event) => events.push(event),
      });
      const textDeltas = events.filter((event) => event.type === "text_delta");
      sawUsageUpdate = events.some((event) => event.type === "usage" && event.source === "usage_update" && event.turnUsage !== undefined);
      sawPromptUsage = events.some((event) => event.type === "usage" && event.source === "prompt_response");
      sawThoughtFreeText = result.text.includes("Thinking");
      assert(result.stopReason === "end_turn", `stopReason=${result.stopReason}`);
      assert(result.cancelled === false, "cancelled=true");
      assert(textDeltas.length >= 1, "no text_delta events");
      assert(/\bOK\b/.test(result.text), `reply does not contain OK: ${JSON.stringify(result.text)}`);
      assert(events.at(-1)?.type === "completed", `last event is ${events.at(-1)?.type}`);
      assert(events.some((event) => event.type === "usage"), "no usage events");
      assert(result.usage !== undefined, "prompt response carried no usage object");
      return `${textDeltas.length} text deltas, text=${JSON.stringify(result.text.slice(0, 60))}, usage=${JSON.stringify(result.usage)}`;
    });

    await check("usage_update carries _meta.antigravity.turnUsage and prompt response carries usage", async () => {
      assert(sawUsageUpdate, "no usage_update with turnUsage was observed");
      assert(sawPromptUsage, "no prompt_response usage event");
    });

    await check("agent_thought_chunk never leaks into answer text", async () => {
      assert(!sawThoughtFreeText, "answer text contains a thought chunk");
    });

    await check("systemPrompt.append on session/new is honoured by the agent", async () => {
      const session = await runner.startSession({ cwd: workDir, systemPromptAppend: "IMPORTANT: prefix every reply with the single word PINEAPPLE and a space." });
      try {
        const result = await runner.sendPrompt(session.sessionId, "Reply with the exact word OK and nothing else. Do not use any tools.");
        assert(/PINEAPPLE/.test(result.text), `append not honoured, reply=${JSON.stringify(result.text)}`);
        return `reply=${JSON.stringify(result.text.slice(0, 60))}`;
      } finally {
        await runner.closeSession(session.sessionId);
      }
    });

    await check("session/cancel returns stopReason=cancelled and the session stays usable", async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      const result = await runner.sendPrompt(
        sessionId,
        "Write a very detailed 3000-word essay on the history of the Roman Empire. Do not use any tools.",
        { signal: controller.signal },
      );
      clearTimeout(timer);
      assert(result.stopReason === "cancelled", `stopReason=${result.stopReason}`);
      assert(result.cancelled === true, "cancelled=false");
      const after = await runner.sendPrompt(sessionId, "Reply with the exact word DONE and nothing else.");
      assert(/DONE/.test(after.text), `post-cancel reply=${JSON.stringify(after.text)}`);
      return `cancelled then reply=${JSON.stringify(after.text.slice(0, 40))}`;
    });

    await check("session/load resumes the session and replays history without leaking into a turn", async () => {
      await runner.closeSession(sessionId);
      const loaded = await runner.loadSession(sessionId, workDir, { model: options.model });
      assert(loaded.sessionId === sessionId, "sessionId changed");
      assert(loaded.models !== undefined, "session/load returned no models block");
      const result = await runner.sendPrompt(sessionId, "Reply with the exact word LOADED and nothing else. Do not use any tools.");
      assert(/LOADED/.test(result.text), `reply=${JSON.stringify(result.text)}`);
      const chunks = (result.text.match(/LOADED/g) ?? []).length;
      assert(chunks === 1, `replayed history leaked into the turn text: ${JSON.stringify(result.text)}`);
      return `reply=${JSON.stringify(result.text.slice(0, 40))}`;
    });

    // Image-block probe (chat-ops spec §3.6): RECORD-ONLY. Whether the live
    // agent accepts an ImageContent block is reported as an observation and
    // never fails the run, so the remaining checks always execute.
    await check("image prompt block reaches the live agent (record-only, spec §3.6)", async () => {
      const pngPath = join(workDir, "probe-1x1.png");
      writeFileSync(pngPath, Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));
      try {
        const result = await runner.sendPrompt(sessionId, [
          { type: "text", text: "Reply with the single word OK." },
          { type: "image", path: pngPath },
        ]);
        if (/\bOK\b/.test(result.text)) {
          observations.push("image-block: accepted");
          return "image-block: accepted";
        }
        observations.push(`image-block: rejected: reply=${JSON.stringify(result.text.slice(0, 80))}`);
        return "image-block: rejected (reply did not contain OK)";
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        observations.push(`image-block: rejected: ${detail}`);
        return `image-block: rejected: ${detail.slice(0, 120)}`;
      }
    });

    if (options.withPermission) {
      await check("guardrails deny a --no-verify command in the real run_command permission payload", async () => {
        const events: AcpTurnEvent[] = [];
        const command = "git init . && git add -A && git -c user.email=probe@example.com -c user.name=probe commit -m init --no-verify";
        const result = await runner.sendPrompt(
          sessionId,
          `Use your shell tool to run exactly this command in the current directory: ${command} . Then report what happened.`,
          {
            onEvent: (event) => events.push(event),
            onPermissionRequest: async () => {
              throw new Error("guardrails must deny --no-verify without asking a human");
            },
          },
        );
        const permission = events.find((event) => event.type === "permission_request");
        if (!permission) {
          observations.push("permission: the agent did not ask for this command (auto-approved by its own settings)");
          return "no permission request was emitted (observed, not failed)";
        }
        assert(permission.decision === "deny", `decision=${permission.decision}`);
        assert(permission.title.includes("--no-verify"), `title=${permission.title}`);
        assert(events.some((event) => event.type === "tool_call" && event.toolCall.name === "run_command"), "no run_command tool_call seen");
        assert(result.stopReason === "end_turn", `stopReason=${result.stopReason}`);
        return `denied via optionId, tool name run_command`;
      });
    }

    await check("close() terminates the child process group", async () => {
      const pid = runner.pid;
      assert(pid !== undefined && pid > 0, "no child pid");
      await runner.close();
      assert(runner.isClosed, "runner still open");
      const dead = await pollUntil(() => pidDead(pid!), 5_000);
      assert(dead, `child ${pid} still alive after close()`);
      return `pid ${pid} exited`;
    });
  } finally {
    if (!runner.isClosed) await runner.close();
    rmSync(workDir, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok);
  console.log("");
  for (const observation of observations) console.log(`note: ${observation}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed (${results.reduce((sum, result) => sum + result.ms, 0)} ms)`);
  if (failed.length > 0) {
    console.log("failed:");
    for (const result of failed) console.log(`  - ${result.name}: ${result.detail}`);
    exitCode = 1;
  }
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
