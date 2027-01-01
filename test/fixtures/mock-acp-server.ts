// Offline mock of the "Antigravity ACP Server" used by the herald tests.
//
// Built with the SAME @agentclientprotocol/sdk app API the runner uses, served
// over stdio (newline-delimited JSON-RPC). Every wire shape below was
// captured from the REAL `agy acp --stdio` 1.5.30 (see
// scripts/verify-live-acp.ts); only the agent version string is changed so
// tests can tell the mock apart from the real agent. The mock emulates prompt
// behaviours selected by markers in the prompt text, so
// `test/acp-runner.test.ts` can exercise the AgyAcpRunner fully offline.
//
// Live-verified behaviours mirrored here:
// - `initialize` result (snake_case duplicates included) and authMethods.
// - `session/new` returns { sessionId, models, modes, configOptions, _meta.tier };
//   `_meta.antigravity.model` is IGNORED by the real agent.
// - Model selection goes through `session/set_config_option`
//   (`configId: "model" | "thought_level" | "mode"`); an unknown model is
//   rejected with JSON-RPC -32602 "Unknown model ID: <value>".
// - `session/load` replays the stored conversation as `session/update`
//   notifications BEFORE answering, then returns a session/new-shaped result.
// - `session/request_permission` offers exactly two options
//   (`allow`/allow_once, `deny`/reject_once) and the toolCall carries the
//   real `run_command` shape (`rawInput.CommandLine`, `args`, `sessionUpdate`).
// - Shell tool calls are `run_command`/kind `execute` with the command line
//   as `title`; file tools are `read_file`/`write_file` with `locations`.
// - Turns emit `agent_thought_chunk` (never part of the answer text),
//   `agent_message_chunk` with `messageId`, and a final `usage_update`
//   carrying `_meta.antigravity.turnUsage`.
// - `session/prompt` and `session/load` on an unknown session fail with
//   -32002 "Session not found"; `session/close` on an unknown session is a
//   no-op `{}`.
//
// Optional environment variables:
// - MOCK_ACP_LOG_FILE: append one JSON line per handled message (used by tests
//   to assert what the runner actually sent).
// - MOCK_ACP_GRANDCHILD_PID_FILE: spawn `sleep 120` in the same process group
//   at startup and write its pid to this file (used to verify process-group
//   teardown).

import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** One select-type config option as reported by the real agent. */
interface SelectConfigOption {
  id: string;
  name: string;
  category: string;
  type: "select";
  currentValue: string;
  options: Array<{ value: string; name: string; description?: string }>;
}

/** Per-session state kept by the mock. */
interface MockSession {
  cwd: string;
  /** Values keyed by config id (`model`, `thought_level`, `mode`). */
  configValues: Map<string, string>;
  /** Conversation replayed by `session/load`, in wire order. */
  history: acp.SessionUpdate[];
}

/** Session ids handed out by `session/new`, remembered for `session/load`. */
const sessions = new Map<string, MockSession>();
/** Sessions that received `session/cancel` while a prompt was in flight. */
const cancelledSessions = new Set<string>();
/** Resolvers for `[hang]` prompts, keyed by session id. */
const hangResolvers = new Map<string, () => void>();
/** Monotonic counter for mock session ids. */
let sessionCounter = 0;
/** Monotonic counter for mock tool-call ids. */
let toolCallCounter = 0;
/** Monotonic counter for `messageId` values, mirroring the agent's `step-N`. */
let stepCounter = 0;

// ---------------------------------------------------------------------------
// Live-captured reference data (agy acp --stdio 1.5.30)
// ---------------------------------------------------------------------------

/** `models.availableModels` exactly as reported by the real agent. */
const AVAILABLE_MODELS: Array<{ modelId: string; name: string }> = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

/** `modes` exactly as reported by the real agent. */
const MODES = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
    { id: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
    { id: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
    { id: "plan", name: "Plan", description: "Plan carefully before executing a task." },
  ],
};

/** Default config values of a fresh real session. */
const DEFAULT_CONFIG_VALUES: Record<string, string> = {
  model: "gemini-4-neon",
  thought_level: "high",
  mode: "default",
};

/** Builds the `configOptions` array for a session from its current values. */
function buildConfigOptions(session: MockSession): SelectConfigOption[] {
  const modelOptions = AVAILABLE_MODELS
    .map((entry) => entry.modelId.replace(/-(low|medium|high|xhigh)$/, ""))
    .filter((value, index, all) => all.indexOf(value) === index)
    .map((value) => ({ value, name: value }));
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: session.configValues.get("model") ?? "", options: modelOptions },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: session.configValues.get("thought_level") ?? "",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: session.configValues.get("mode") ?? "",
      options: MODES.availableModes.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })),
    },
  ];
}

/** `models` block: the real agent derives `currentModelId` from model + thought_level. */
function buildModels(session: MockSession) {
  const model = session.configValues.get("model") ?? DEFAULT_CONFIG_VALUES.model!;
  const level = session.configValues.get("thought_level") ?? DEFAULT_CONFIG_VALUES.thought_level!;
  const combined = `${model}-${level}`;
  const currentModelId = AVAILABLE_MODELS.some((entry) => entry.modelId === combined) ? combined : model;
  return { availableModels: AVAILABLE_MODELS, currentModelId };
}

/** Session/new- and session/load-shaped result for an existing session. */
function sessionShape(sessionId: string): acp.NewSessionResponse {
  const session = sessions.get(sessionId)!;
  return {
    sessionId,
    models: buildModels(session),
    modes: MODES,
    configOptions: buildConfigOptions(session),
    _meta: {
      antigravity: {
        tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/g1-upgrade" },
      },
    },
  } as unknown as acp.NewSessionResponse;
}

// ---------------------------------------------------------------------------
// Optional file logging
// ---------------------------------------------------------------------------

/** Appends one JSON line to MOCK_ACP_LOG_FILE when that env var is set. */
function logLine(entry: Record<string, unknown>): void {
  const file = process.env.MOCK_ACP_LOG_FILE;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch {
    // Logging must never break the mock agent.
  }
}

// ---------------------------------------------------------------------------
// Optional grandchild process (same process group, not detached)
// ---------------------------------------------------------------------------

const grandchildPidFile = process.env.MOCK_ACP_GRANDCHILD_PID_FILE;
if (grandchildPidFile) {
  const grandchild = spawn("sleep", ["120"], { stdio: "ignore" });
  try {
    writeFileSync(grandchildPidFile, String(grandchild.pid));
  } catch {
    // Ignore write failures; the test polls for the file anyway.
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

// Exact `initialize` result captured from the real Antigravity ACP Server
// 1.5.30 (snake_case duplicates included on purpose). Only the version is
// changed so tests can tell the mock apart from the real agent.
const HANDSHAKE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    load_session: true,
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    sessionCapabilities: {
      resume: {},
      close: {},
      load: {},
      list: {},
      additionalDirectories: {},
      fork: {},
    },
    session_capabilities: {
      resume: {},
      close: {},
      load: {},
      list: {},
      additionalDirectories: {},
      fork: {},
    },
    mcpCapabilities: { http: true },
    mcp_capabilities: { http: true },
    auth: { logout: {} },
    _meta: {
      antigravity: {
        tier: true,
        systemPrompt: { append: true },
        autoReview: true,
        turnUsage: true,
      },
    },
  },
  agentInfo: { name: "Antigravity ACP Server", version: "mock-1.5.30" },
  authMethods: [
    {
      id: "oauth-personal",
      name: "Continue with Google",
      description: "Log in with your Google account",
    },
    {
      id: "gemini-api-key",
      name: "Gemini API key",
      description: "Use an API key with Gemini Developer API",
    },
    {
      id: "agent-platform",
      name: "Gemini Enterprise Agent Platform",
      description:
        "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials",
    },
  ],
} as unknown as acp.InitializeResponse;

/** Real agent for unknown sessions: {"code":-32002,"message":"Session not found: <id>"}. */
function sessionNotFound(sessionId: string): acp.RequestError {
  return new acp.RequestError(-32002, `Session not found: ${sessionId}`);
}

/** Small pause so separate notifications arrive as separate stream chunks. */
function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Concatenates the text of all text content blocks in a prompt request. */
function promptText(params: acp.PromptRequest): string {
  return params.prompt
    .filter((block) => block.type === "text")
    .map((block) => (block as { type: "text"; text: string }).text)
    .join("");
}

/** Sends one `session/update` notification and records it in the session history. */
async function pushUpdate(
  client: acp.AgentContext,
  sessionId: string,
  update: acp.SessionUpdate,
): Promise<void> {
  sessions.get(sessionId)?.history.push(update);
  await client.notify(acp.methods.client.session.update, { sessionId, update });
}

/** Sends one `session/update` agent_message_chunk notification (`messageId` like the real agent). */
async function notifyText(client: acp.AgentContext, sessionId: string, text: string): Promise<void> {
  await pushUpdate(client, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId: `step-${stepCounter}`,
  });
}

/** The default turn: a thought chunk, three text chunks, a read_file tool call
 * (+ update), a usage_update with turnUsage, and the final usage object. */
async function defaultTurn(client: acp.AgentContext, sessionId: string): Promise<acp.PromptResponse> {
  const session = sessions.get(sessionId);
  const cwd = session?.cwd ?? process.cwd();
  stepCounter += 1;
  await pushUpdate(client, sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Thinking about the request" },
    messageId: `step-${stepCounter}`,
  });
  await tick();
  await notifyText(client, sessionId, "Hello");
  await tick();
  await notifyText(client, sessionId, ", ");
  await tick();
  await notifyText(client, sessionId, "world");
  await tick();
  await pushUpdate(client, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "call-default",
    title: "File README.md",
    name: "read_file",
    kind: "read",
    status: "in_progress",
    rawInput: { Path: `${cwd}/README.md` },
    locations: [{ path: `${cwd}/README.md` }],
  });
  await tick();
  await pushUpdate(client, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-default",
    title: "File README.md",
    name: "read_file",
    kind: "read",
    status: "completed",
    rawInput: { Path: `${cwd}/README.md` },
    locations: [{ path: `${cwd}/README.md` }],
  });
  await tick();
  const turnUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  await pushUpdate(client, sessionId, {
    sessionUpdate: "usage_update",
    used: 1234,
    size: 1048576,
    _meta: { antigravity: { turnUsage } },
  });
  await tick();
  return {
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5 },
  } as unknown as acp.PromptResponse;
}

/** The two permission options the real agent offers for every tool call. */
const REAL_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

/**
 * Builds the real `run_command` tool-call shape for a shell command:
 * `rawInput.CommandLine` (PascalCase), `args` duplicating rawInput, the
 * command line as `title`, kind `execute`, no locations.
 */
function shellToolCall(toolCallId: string, command: string, status: "pending" | "in_progress" | "completed"): acp.ToolCallUpdate {
  const rawInput = { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: "Run shell command" };
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    name: "run_command",
    args: rawInput,
    status,
    kind: "execute",
    title: command,
    rawInput,
  } as unknown as acp.ToolCallUpdate;
}

/** Runs the `session/request_permission` round-trip and reports the outcome. */
async function permissionRoundTrip(
  client: acp.AgentContext,
  sessionId: string,
  toolCall: acp.ToolCallUpdate,
  options: acp.PermissionOption[],
  textPrefix: string,
): Promise<acp.PromptResponse> {
  await notifyText(client, sessionId, "before-permission");
  await tick();
  await pushUpdate(client, sessionId, { ...toolCall, status: "in_progress" } as unknown as acp.SessionUpdate);
  await tick();
  await pushUpdate(client, sessionId, { ...toolCall, status: "pending" } as unknown as acp.SessionUpdate);
  let outcome: string;
  try {
    const response = await client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall,
      options,
    });
    outcome =
      response.outcome.outcome === "selected" ? response.outcome.optionId : response.outcome.outcome;
  } catch (err) {
    outcome = `error:${err instanceof Error ? err.message : String(err)}`;
  }
  logLine({ method: "permission_outcome", params: { toolCallId: toolCall.toolCallId, outcome } });
  await tick();
  await pushUpdate(
    client,
    sessionId,
    { ...toolCall, status: "completed" } as unknown as acp.SessionUpdate,
  );
  await tick();
  await notifyText(client, sessionId, `${textPrefix}=${outcome}`);
  await tick();
  return { stopReason: "end_turn" };
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

const app = acp.agent({ name: "mock-antigravity-acp" });

app.onRequest(acp.methods.agent.initialize, (ctx) => {
  logLine({ method: "initialize", params: ctx.params });
  return HANDSHAKE;
});

app.onRequest(acp.methods.agent.session.new, (ctx) => {
  logLine({ method: "session/new", params: ctx.params });
  sessionCounter += 1;
  const sessionId = `sess-mock-${sessionCounter}`;
  sessions.set(sessionId, {
    cwd: ctx.params.cwd,
    configValues: new Map(Object.entries(DEFAULT_CONFIG_VALUES)),
    history: [],
  });
  return sessionShape(sessionId);
});

app.onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
  logLine({ method: "session/set_config_option", params: ctx.params });
  const session = sessions.get(ctx.params.sessionId);
  if (!session) {
    throw sessionNotFound(ctx.params.sessionId);
  }
  const { configId } = ctx.params;
  const value = String(ctx.params.value);
  const option = buildConfigOptions(session).find((candidate) => candidate.id === configId);
  if (option === undefined) {
    throw new acp.RequestError(-32602, `Unknown config option: ${configId}`);
  }
  if (!option.options.some((candidate) => candidate.value === value)) {
    // Real agent: {"code":-32602,"message":"Unknown model ID: not-a-real-model"}
    throw new acp.RequestError(
      -32602,
      configId === "model" ? `Unknown model ID: ${value}` : `Invalid value for ${configId}: ${value}`,
    );
  }
  session.configValues.set(configId, value);
  return { configOptions: buildConfigOptions(session) } satisfies acp.SetSessionConfigOptionResponse;
});

app.onRequest(acp.methods.agent.session.load, async (ctx) => {
  logLine({ method: "session/load", params: ctx.params });
  const session = sessions.get(ctx.params.sessionId);
  if (!session) {
    throw sessionNotFound(ctx.params.sessionId);
  }
  session.cwd = ctx.params.cwd;
  // Real agent: replays the stored conversation as session/update
  // notifications BEFORE the session/load response.
  for (const update of session.history) {
    await ctx.client.notify(acp.methods.client.session.update, { sessionId: ctx.params.sessionId, update });
    await tick();
  }
  return sessionShape(ctx.params.sessionId);
});

app.onRequest(acp.methods.agent.session.close, (ctx) => {
  logLine({ method: "session/close", params: ctx.params });
  // Real agent: `{}` for both known and unknown session ids.
  return {};
});

app.onNotification(acp.methods.agent.session.cancel, (ctx) => {
  logLine({ method: "session/cancel", params: ctx.params });
  cancelledSessions.add(ctx.params.sessionId);
  const resolveHang = hangResolvers.get(ctx.params.sessionId);
  if (resolveHang) {
    hangResolvers.delete(ctx.params.sessionId);
    resolveHang();
  }
});

app.onRequest(acp.methods.agent.session.prompt, async (ctx) => {
  logLine({ method: "session/prompt", params: ctx.params });
  const sessionId = ctx.params.sessionId;
  const session = sessions.get(sessionId);
  if (!session) {
    throw sessionNotFound(sessionId);
  }
  const text = promptText(ctx.params);
  const client = ctx.client;

  // The real agent records the user turn in the history that session/load replays.
  await pushUpdate(client, sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  await pushUpdate(client, sessionId, {
    sessionUpdate: "usage_update",
    used: 0,
    size: 1048576,
  });

  // Markers, first match wins.
  if (text.includes("[garbage]")) {
    // A malformed (non-JSON) line on stdout: the ACP SDK answers it with a
    // -32600 parse error and must keep the connection usable for real messages.
    process.stdout.write("this is not json\r\n");
    return await defaultTurn(client, sessionId);
  }
  if (text.includes("[crash]")) {
    // Synchronous stderr write so the parent reliably captures it, then exit
    // with a non-zero code to simulate an agent process crash.
    process.stderr.write("mock: crashing on purpose\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.exit(3);
  }
  if (text.includes("[huge-line]")) {
    // A single stdout line above the SDK's 32 MiB message limit. The SDK is
    // expected to reject it (MessageTooLargeError) without processing it.
    process.stderr.write("mock: oversized line\n");
    try {
      const chunk = "x".repeat(1024 * 1024);
      for (let i = 0; i < 33; i++) {
        if (!process.stdout.write(chunk)) break; // parent stopped reading
      }
      process.stdout.write("\n");
    } catch {
      // EPIPE & co: the parent is gone.
    }
    return { stopReason: "end_turn" };
  }
  if (text.includes("[quota-error]")) {
    throw new acp.RequestError(-32003, "Quota exceeded for pool gemini-4-hydrogen", {
      pool: "gemini-4-hydrogen",
      remaining: 0,
    });
  }
  if (text.includes("[quota-http]")) {
    throw new acp.RequestError(-32000, "HTTP 429 Too Many Requests", { status: 429 });
  }
  if (text.includes("[error]")) {
    throw new acp.RequestError(-32603, "Internal error: boom");
  }
  if (text.includes("[slow]")) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (cancelledSessions.has(sessionId)) {
      return { stopReason: "cancelled" };
    }
    return await defaultTurn(client, sessionId);
  }
  if (text.includes("[hang]")) {
    await new Promise<void>((resolve) => hangResolvers.set(sessionId, resolve));
    return { stopReason: "cancelled" };
  }
  if (text.includes("[quota-text]")) {
    await notifyText(
      client,
      sessionId,
      "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
    );
    await tick();
    return { stopReason: "end_turn" };
  }
  const permissionMarker = /\[permission:([^\]]*)\]/.exec(text);
  if (permissionMarker) {
    toolCallCounter += 1;
    const command = permissionMarker[1] ?? "";
    return await permissionRoundTrip(
      client,
      sessionId,
      shellToolCall(`call_${toolCallCounter}`, command, "pending"),
      REAL_OPTIONS,
      "permission",
    );
  }
  if (text.includes("[interaction]")) {
    return await permissionRoundTrip(
      client,
      sessionId,
      {
        sessionUpdate: "tool_call",
        toolCallId: "interaction_1",
        title: "Do you want to proceed?",
        name: "ask_question",
        kind: "other",
        status: "pending",
      } as unknown as acp.ToolCallUpdate,
      [
        { optionId: "ans-yes", name: "Yes", kind: "allow_once" },
        { optionId: "ans-no", name: "No", kind: "reject_once" },
      ],
      "interaction",
    );
  }
  if (text.includes("[retry-mid-turn]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Draft plan:\n1. **`item_1`**\n2. **`t_partial");
    await tick();
    // Aborted mid-formatting without a tool call; retries as a new step with leading separator.
    stepCounter += 1;
    await notifyText(client, sessionId, "\n\nConfirmed! ");
    await tick();
    await notifyText(client, sessionId, "Clean retried answer.");
    await tick();
    return { stopReason: "end_turn" };
  }
  if (text.includes("[retry-after-thought]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Aborted partial before thought retry");
    await tick();
    stepCounter += 1;
    await pushUpdate(client, sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Retrying from scratch" },
      messageId: `step-${stepCounter}`,
    });
    await tick();
    await pushUpdate(client, sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-retry-thought",
      title: "Check status",
      name: "read_file",
      kind: "read",
      status: "completed",
      rawInput: { Path: `${session.cwd}/README.md` },
      locations: [{ path: `${session.cwd}/README.md` }],
    });
    await tick();
    await notifyText(client, sessionId, "Fresh answer after thought retry");
    await tick();
    return { stopReason: "end_turn" };
  }
  if (text.includes("[retry-after-tool]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Checking files...\n");
    await tick();
    await pushUpdate(client, sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-keep-prefix",
      title: "File README.md",
      name: "read_file",
      kind: "read",
      status: "completed",
      rawInput: { Path: `${session.cwd}/README.md` },
      locations: [{ path: `${session.cwd}/README.md` }],
    });
    await tick();
    stepCounter += 1;
    await notifyText(client, sessionId, "Stale **`broken");
    await tick();
    // Step after tool call aborts and retries as a new step; pre-tool text stays intact.
    stepCounter += 1;
    await notifyText(client, sessionId, "All checks passed.");
    await tick();
    return { stopReason: "end_turn" };
  }
  if (text.includes("[retry-meta-reset]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Stale attempt");
    await tick();
    await pushUpdate(client, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Clean replacement" },
      messageId: `step-${stepCounter}`,
      _meta: { reset: true },
    });
    await tick();
    return { stopReason: "end_turn" };
  }
  if (text.includes("[response-authoritative]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Aborted partial chunk");
    await tick();
    return {
      stopReason: "end_turn",
      text: "Authoritative final answer",
    } as unknown as acp.PromptResponse;
  }
  if (text.includes("[response-authoritative-identical]")) {
    stepCounter += 1;
    await notifyText(client, sessionId, "Same final text");
    await tick();
    return {
      stopReason: "end_turn",
      text: "Same final text",
    } as unknown as acp.PromptResponse;
  }
  if (text.includes("[echo-blocks]")) {
    // Image-prompt probe (chat-ops spec §3.6): report the content-block types
    // the request actually carried, e.g. "blocks:text,image".
    const types = ctx.params.prompt.map((block) => block.type).join(",");
    await notifyText(client, sessionId, `blocks:${types}`);
    await tick();
    return { stopReason: "end_turn" };
  }
  return await defaultTurn(client, sessionId);
});

// ---------------------------------------------------------------------------
// Serve over stdio
// ---------------------------------------------------------------------------

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);
const conn = app.connect(stream);
// Keep a reference so the connection is not garbage collected, and exit once
// the client disconnects (stdin closed / stream torn down).
void conn.closed.then(() => process.exit(0));

// MOCK_ACP_IGNORE_SIGTERM=1: refuse SIGTERM so tests can prove the runner's
// SIGTERM -> SIGKILL escalation actually reaches a stubborn child.
if (process.env.MOCK_ACP_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {
    process.stderr.write("mock: ignoring SIGTERM\n");
  });
}
