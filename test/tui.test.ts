// Unit and lifecycle tests for the inline scrollback Terminal TUI (src/channels/tui.ts).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openDatabase } from "../src/db";
import { appConfigSchema } from "../src/config";
import { HubOrchestrator } from "../src/hub/orchestrator";
import {
  appendMessage,
  createApprovalRecord,
  createTask,
  getApprovalRecord,
  resolveApprovalRecord,
  type ApprovalRecord,
} from "../src/kanban/state";
import { startWsServer, type WsServerHandle } from "../src/channels/ws-server";
import type { AgentRunner, StartSessionResult } from "../src/acp/runner";
import { MultiLineEditor, createKeyParser } from "../src/channels/tui-editor";
import { CHAT_EXIT_DISCONNECTED, CHAT_EXIT_OK, formatToolCallSummary, runCliChat } from "../src/channels/cli-chat";
import { createTheme } from "../src/channels/tui-theme";
import { renderHelpCard } from "../src/channels/tui-banner";
import { runCli } from "../src/cli";
import {
  DEFAULT_APPROVAL_GRACE_MS,
  TUI_COMMAND_CATALOG,
  TUI_SLASH_COMMANDS,
  buildDockRows,
  extractApprovalNoticeId,
  formatAssistantBlock,
  formatNoticeBlock,
  formatTerminalTabTitle,
  formatToolTree,
  formatUserBlock,
  formatVersionMismatchNotice,
  matchSlashCommandEntries,
  matchSlashCommands,
  renderApprovalCard,
  renderMarkdownLines,
  runTuiChat,
  stripTerminalEscapes,
  visibleWidth,
  wrapAnsiLine,
  type TuiState,
} from "../src/channels/tui";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

const plainTheme = createTheme("none");
const trueTheme = createTheme("truecolor");

function makeState(overrides: Partial<TuiState> = {}): TuiState {
  return {
    profile: "demo-profile",
    version: "0.2.2",
    executionMode: "gated",
    models: { hub: "gemini-4-hydrogen-low", worker: "gemini-4-argon-medium", judge: "gemini-4-argon-low" },
    skillsCount: 4,
    projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }],
    activeTasks: [],
    connected: true,
    reconnecting: false,
    reconnectDelayMs: null,
    telegramEnabled: true,
    counts: { in_progress: 2, ready: 3, done: 5 },
    items: [],
    pendingApprovals: [],
    busy: false,
    activeTool: null,
    activeToolStartedAtMs: null,
    spinnerFrame: 0,
    queuedCount: 0,
    attachments: [],
    scrollOffset: 0,
    expandedTools: false,
    streamingItem: null,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "ap_999",
    taskId: "t_42",
    acpSessionId: null,
    toolCallId: null,
    preview: "rm -rf /tmp/test-output",
    status: "pending",
    resolvedBy: null,
    createdAt: 1000,
    resolvedAt: null,
    ...overrides,
  };
}

interface FakeTtyInput extends PassThrough {
  isTTY: boolean;
  isRaw: boolean;
  rawCalls: boolean[];
  pauseCalls: number;
  unrefCalls: number;
  setRawMode: (mode: boolean) => FakeTtyInput;
  unref: () => FakeTtyInput;
}

interface FakeTtyOutput extends PassThrough {
  isTTY: boolean;
  columns: number;
  rows: number;
}

function createFakeTty(cols = 80, rows = 24): {
  input: FakeTtyInput;
  output: FakeTtyOutput;
  getOutput: () => string;
} {
  const input = new PassThrough() as FakeTtyInput;
  input.isTTY = true;
  input.isRaw = false;
  input.rawCalls = [];
  input.pauseCalls = 0;
  input.unrefCalls = 0;
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    input.rawCalls.push(mode);
    return input;
  };
  const origPause = input.pause.bind(input);
  input.pause = () => {
    input.pauseCalls += 1;
    return origPause();
  };
  input.unref = () => {
    input.unrefCalls += 1;
    return input;
  };

  const output = new PassThrough() as FakeTtyOutput;
  output.isTTY = true;
  output.columns = cols;
  output.rows = rows;
  let captured = "";
  output.on("data", (chunk: Buffer) => {
    captured += chunk.toString("utf8");
  });

  return { input, output, getOutput: () => captured };
}

async function pollUntil(fn: () => boolean, timeoutMs = 3000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("pollUntil: condition not met in time");
}

function makeFakeRunner(onPrompt?: (text: string) => void): AgentRunner {
  return {
    startSession: async (): Promise<StartSessionResult> => ({
      sessionId: "s_tui",
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
      sessionId,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    sendPrompt: async (sessionId: string, text: string) => {
      onPrompt?.(text);
      return { sessionId, stopReason: "end_turn", text: "ack", cancelled: false };
    },
    cancel: async () => {},
    closeSession: async () => {},
    close: async () => {},
  };
}

describe("width, wrap, escape sanitization, and markdown re-exports", () => {
  test("visibleWidth strips ANSI and counts Cyrillic and wide emoji", () => {
    expect(visibleWidth("\x1b[1;32mhello\x1b[0m")).toBe(5);
    expect(visibleWidth("\x1b[38;5;214mПривет\x1b[0m")).toBe(6);
    expect(visibleWidth("⠋ Привет 🚀")).toBe(11);
  });

  test("wrapAnsiLine preserves compound SGR across wrapped rows", () => {
    const lines = wrapAnsiLine("\x1b[1m\x1b[36mhello world again\x1b[0m", 11);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("\x1b[1m\x1b[36m");
    expect(lines[1]).toContain("\x1b[1m\x1b[36m");
    expect(stripAnsi(lines[0]!)).toBe("hello world");
    expect(stripAnsi(lines[1]!)).toBe("again");
  });

  test("stripTerminalEscapes removes CSI, OSC, DCS, bare ESC, and C0/C1 controls", () => {
    const dirty = "\x1b[?1000h\x1b[2J\x1b]52;c;abc\x07\x1b]0;title\x1b\\\x1bP1$r\x1b\\\x1b[31mhi\x1b[0m\tПривет\n🚀\x00\x7f";
    expect(stripTerminalEscapes(dirty)).toBe("hi\tПривет\n🚀");
  });

  test("renderMarkdownLines renders framed code blocks and tables via tui-markdown", () => {
    const md = [
      "| Name | OK |",
      "| --- | --- |",
      "| a | yes |",
    ].join("\n");
    const lines = renderMarkdownLines(md, 40, plainTheme);
    expect(lines[0]!.startsWith("┌")).toBe(true);
    expect(lines.join("\n")).toContain("Name");
    expect(lines.join("\n")).toContain("yes");
  });
});

describe("slash command catalog and matching", () => {
  test("TUI_COMMAND_CATALOG includes local and daemon commands with descriptions", () => {
    expect(TUI_SLASH_COMMANDS).toEqual(TUI_COMMAND_CATALOG.map((e) => e.cmd));
    for (const cmd of ["/tasks", "/ui", "/status", "/copy", "/new", "/stop", "/clear", "/help", "/exit"]) {
      const entry = TUI_COMMAND_CATALOG.find((e) => e.cmd === cmd);
      expect(entry).toBeDefined();
      expect(entry!.description.length).toBeGreaterThan(3);
    }
    expect(matchSlashCommands("/ta")).toEqual(["/tasks", "/task"]);
    expect(matchSlashCommands("/ap")).toEqual(["/approve"]);
    expect(matchSlashCommands("/a")).toEqual(["/approve", "/a", "/attach"]);
    expect(matchSlashCommands("/")).toEqual([...TUI_SLASH_COMMANDS]);
    expect(matchSlashCommands("hello")).toEqual([]);
    expect(matchSlashCommands("/tasks\nsecond")).toEqual([]);
    expect(matchSlashCommands("/approve a_1")).toEqual([]);
    expect(matchSlashCommandEntries("/ui")).toEqual([
      expect.objectContaining({ cmd: "/ui", description: expect.any(String) }),
    ]);
  });
});

describe("block formatters (no You/Herald/System labels)", () => {
  test("formatUserBlock renders clean › prompt for cli and [telegram] › pill without background fill or You label", () => {
    const cliLines = formatUserBlock({ source: "cli", content: "hello world", files: ["/tmp/a.txt"] }, 40, trueTheme);
    const cliPlain = cliLines.map(stripAnsi);
    expect(cliPlain.join("\n")).not.toContain("You");
    expect(cliPlain[0]!.startsWith("› ")).toBe(true);
    expect(cliPlain[0]).toContain("hello world");
    expect(cliPlain[1]!.startsWith("  ")).toBe(true);
    expect(cliPlain[1]).toContain("/tmp/a.txt");
    expect(cliLines[0]).not.toContain("\x1b[48;");
    expect(cliLines[0]).not.toContain("▎");
    for (const line of cliLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }

    const tgLines = formatUserBlock({ source: "telegram", content: "from phone" }, 50, plainTheme);
    expect(tgLines[0]!.startsWith("[telegram] › ")).toBe(true);
    expect(tgLines[0]).toContain("from phone");
    expect(tgLines.join("\n")).not.toContain("You");

    const dirty = formatUserBlock({ source: "cli\x1b[31m", content: "hi\x1b]0;evil\x07" }, 40, plainTheme);
    expect(dirty.join("\n")).not.toContain("\x1b");
  });

  test("formatAssistantBlock renders sky ● lead-in without Herald label and handles markdown", () => {
    const lines = formatAssistantBlock(
      { content: "First line\nSecond line\n\n- bullet", files: ["/tmp/out.png"] },
      40,
      trueTheme,
    );
    const plain = lines.map(stripAnsi);
    expect(plain.join("\n")).not.toContain("Herald");
    expect(plain[0]!.startsWith("● First line")).toBe(true);
    expect(lines[0]).toContain("38;2;56;189;248");
    expect(plain[1]).toBe("  Second line");
    expect(plain.some((l) => l.startsWith("  • bullet"))).toBe(true);
    expect(plain.some((l) => l.includes("/tmp/out.png"))).toBe(true);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }
  });

  test("formatToolTree shows live elapsed timers, compact <=3 tree, >3 collapsed summary, and expanded view", () => {
    const streaming = formatToolTree(
      [
        { id: "1", summary: "read file", status: "done", startedAtMs: 1000, endedAtMs: 1300 },
        { id: "2", summary: "run tests", status: "active", startedAtMs: 1600 },
      ],
      60,
      plainTheme,
      { streaming: true, spinnerFrame: 0, nowMs: 3000 },
    );
    expect(streaming[0]).toContain("✓ read file (0.3s)");
    expect(streaming[1]).toContain("⠋ run tests (1.4s)");

    const twoDone = formatToolTree(
      [
        { id: "1", summary: "lint", status: "done", startedAtMs: 1000, endedAtMs: 1200 },
        { id: "2", summary: "test", status: "done", startedAtMs: 1200, endedAtMs: 2500 },
      ],
      60,
      plainTheme,
      { nowMs: 3000 },
    );
    expect(twoDone.some((l) => l.includes("├─ ✓ lint") && l.includes("0.2s"))).toBe(true);
    expect(twoDone.some((l) => l.includes("├─ ✓ test") && l.includes("1.3s"))).toBe(true);
    expect(twoDone.some((l) => l.includes("╰─ 2 tool calls") && l.includes("Ctrl+O"))).toBe(true);

    const four = [
      { id: "1", summary: "step one", status: "done" as const, startedAtMs: 0, endedAtMs: 200 },
      { id: "2", summary: "step two", status: "done" as const, startedAtMs: 200, endedAtMs: 500 },
      { id: "3", summary: "step three", status: "done" as const, startedAtMs: 500, endedAtMs: 1000 },
      { id: "4", summary: "step four", status: "done" as const, startedAtMs: 1000, endedAtMs: 1800 },
    ];
    const collapsed = formatToolTree(four, 60, plainTheme, { expanded: false, nowMs: 2000 });
    expect(collapsed.length).toBe(1);
    expect(collapsed[0]).toContain("╰─ ✓ 4 tool calls");
    expect(collapsed[0]).toContain("1.8s");
    expect(collapsed[0]).toContain("Ctrl+O to expand");

    const expanded = formatToolTree(four, 60, plainTheme, { expanded: true, nowMs: 2000 });
    expect(expanded.length).toBe(5);
    expect(expanded.some((l) => l.includes("step one"))).toBe(true);
    expect(expanded.some((l) => l.includes("step four"))).toBe(true);
  });

  test("formatNoticeBlock omits System: prefix and formats event strips cleanly", () => {
    const start = formatNoticeBlock("▶ Task t_1 started", 60, plainTheme);
    expect(start.join("\n")).not.toContain("System:");
    expect(start[0]).toContain("▶ Task t_1 started");

    const done = formatNoticeBlock("Task t_1 done", 60, plainTheme);
    expect(done.join("\n")).not.toContain("System:");
    expect(done[0]).toContain("✓");
    expect(done[0]).toContain("Task t_1 done");

    const paused = formatNoticeBlock("⏸ Task t_2 waiting approval", 60, plainTheme);
    expect(paused[0]).toContain("⏸ Task t_2 waiting approval");

    const err = formatNoticeBlock("boom failure", 60, plainTheme, "error");
    expect(err[0]).toContain("✕ boom failure");
  });
});

describe("renderApprovalCard", () => {
  test("renders rounded bordered interactive card with selector highlight and (+N more)", () => {
    const approvals = [
      makeApproval({ id: "ap_42", taskId: "t_7", preview: "npm publish --tag next" }),
      makeApproval({ id: "ap_43", taskId: "t_8", preview: "git push" }),
    ];

    const linesApprove = renderApprovalCard(approvals, 64, trueTheme, 0);
    const plainApprove = linesApprove.map(stripAnsi);
    expect(plainApprove[0]!.startsWith("╭─ ⚠ Approval needed · task t_7 (+1 more)")).toBe(true);
    expect(plainApprove[0]!.endsWith("╮")).toBe(true);
    expect(plainApprove.join("\n")).toContain("ap_42");
    expect(plainApprove.join("\n")).toContain("npm publish --tag next");
    expect(plainApprove.some((l) => l.includes("❯ 1. Approve once   (Enter / y)"))).toBe(true);
    expect(plainApprove.some((l) => l.includes("  2. Deny           (n / Esc)"))).toBe(true);
    expect(plainApprove[plainApprove.length - 1]!.startsWith("╰")).toBe(true);
    for (const line of linesApprove) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(64);
    }

    const linesDeny = renderApprovalCard(approvals, 64, plainTheme, 1);
    expect(linesDeny.some((l) => l.includes("  1. Approve once   (Enter / y)"))).toBe(true);
    expect(linesDeny.some((l) => l.includes("❯ 2. Deny           (n / Esc)"))).toBe(true);

    expect(renderApprovalCard([], 64, plainTheme, 0)).toEqual([]);
  });

  test("sanitizes escapes and never exceeds narrow terminal width", () => {
    const wide = renderApprovalCard(
      [makeApproval({ id: "ap\x1b[31m1", taskId: "", preview: "echo \x1b]0;bad\x07\nhi" })],
      48,
      plainTheme,
      0,
    );
    expect(wide.join("\n")).not.toContain("\x1b");
    expect(wide[0]).toContain("hub turn");
    for (const line of wide) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(48);
    }

    const narrow = renderApprovalCard(
      [makeApproval({ id: "ap1", taskId: "", preview: "echo hi" })],
      28,
      plainTheme,
      0,
    );
    for (const line of narrow) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(28);
    }
  });

  test("renders 4-row scoped card with Approve for this task (task) vs Allow for session (hub)", () => {
    const taskScoped = {
      ...makeApproval({ id: "ap_99", taskId: "t_9", preview: "bun test" }),
      reason: "Supervised-shell mode requires approval\x1b[31m!",
      suggestedRule: { kind: "command_prefix" as const, pattern: "^bun\\s+test(?:\\s|$)", label: "bun test" },
    };
    const lines = renderApprovalCard([taskScoped], 64, plainTheme, 2);
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).toContain("Reason: Supervised-shell mode requires approval!");
    expect(joined).toContain("Rule: cmd bun test");
    expect(lines.some((l) => l.includes("  1. Approve once          (Enter / y)"))).toBe(true);
    expect(lines.some((l) => l.includes("  2. Approve for this task (s)"))).toBe(true);
    expect(lines.some((l) => l.includes("❯ 3. Always allow          (a)"))).toBe(true);
    expect(lines.some((l) => l.includes("  4. Deny                  (n / Esc)"))).toBe(true);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(64);
    }

    const hubScoped = { ...taskScoped, taskId: "" };
    const hubLines = renderApprovalCard([hubScoped], 64, plainTheme, 1);
    expect(hubLines.some((l) => l.includes("❯ 2. Allow for session (s)"))).toBe(true);
    expect(hubLines.some((l) => l.includes("  3. Always allow      (a)"))).toBe(true);
  });

  test("renders supervisorReason prominently before preview and hides Always allow for sessionOnly rules", () => {
    const escalated = {
      ...makeApproval({
        id: "ap_sup",
        taskId: "t_11",
        preview: "# leading comment\n\nSSH=(ssh -i ~/.ssh/id_ed25519 root@192.0.2.10)\n\"${SSH[@]}\" \"docker ps\"",
      }),
      supervisorReason: "Connects to prod host 192.0.2.10 via SSH",
      reason: "Escalated by hub (Connects to prod host 192.0.2.10 via SSH) · Remote/network command (ssh) requires supervisor review",
      suggestedRule: {
        kind: "command_prefix" as const,
        pattern: "^ssh.*root@192\\.0\\.2\\.10(?:\\s|$)",
        label: "ssh root@192.0.2.10",
        sessionOnly: true as const,
      },
    };
    const lines = renderApprovalCard([escalated], 80, plainTheme, 1);
    const joined = lines.join("\n");
    const supIdx = joined.indexOf("Supervisor: Connects to prod host 192.0.2.10 via SSH");
    const reasonIdx = joined.indexOf("Reason: Remote/network command (ssh) requires supervisor review");
    const previewIdx = joined.indexOf("ap_sup · SSH=(ssh -i");
    expect(supIdx).toBeGreaterThan(-1);
    expect(reasonIdx).toBeGreaterThan(supIdx);
    expect(previewIdx).toBeGreaterThan(supIdx);
    expect(joined).not.toContain("Escalated by hub (");
    expect(joined).not.toContain("# leading comment");
    expect(joined).toContain("Rule: cmd ssh root@192.0.2.10");
    expect(lines.some((l) => l.includes("  1. Approve once          (Enter / y)"))).toBe(true);
    expect(lines.some((l) => l.includes("❯ 2. Approve for this task (s)"))).toBe(true);
    expect(lines.some((l) => l.includes("  3. Deny                  (n / Esc)"))).toBe(true);
    expect(joined).not.toContain("Always allow");
  });
});

describe("buildDockRows", () => {
  test("renders interactive slash palette, rounded composer, footer, and clamps long streaming replies", () => {
    const editor = new MultiLineEditor();
    editor.setValue("/t");

    const built = buildDockRows(
      makeState({
        busy: true,
        activeTool: "running tests",
        activeToolStartedAtMs: 1000,
        streamingItem: {
          kind: "assistant",
          streaming: true,
          content: Array.from({ length: 40 }, (_, i) => `Stream line ${i + 1}`).join("\n"),
        },
        pendingApprovals: [makeApproval({ id: "ap_7", preview: "rm -rf /tmp/x" })],
      }),
      editor,
      80,
      20,
      plainTheme,
      { slashSelectedIndex: 0, slashDismissed: false, approvalSelectedIndex: 0, nowMs: 2500 },
    );

    const joined = built.lines.join("\n");
    expect(joined).not.toContain("\x1b[?1049h");
    expect(joined).not.toContain("\x1b[?1000h");
    expect(joined).not.toContain("\x1b[?1006h");
    expect(built.lines.length).toBeLessThanOrEqual(20);
    expect(joined).toContain("… streaming (earlier lines commit on finish)");
    expect(joined).toContain("Stream line 40");
    expect(joined).toContain("Approval needed");
    expect(joined).toContain("❯ /tasks");
    expect(joined).toContain("Show Kanban board summary");
    expect(joined).toContain("│ › /t");
    expect(joined).toContain("● demo-profile · TG · 2 active · 3 ready");
    expect(joined).not.toContain("Shift+Enter newline");
    expect(joined).not.toContain("Ctrl+O tools");
    expect(built.cursorRow).toBeGreaterThanOrEqual(0);
    expect(built.cursorRow).toBeLessThan(built.lines.length);
    expect(built.cursorCol).toBe(4 + 2 + 1); // "│ › " + "/t" + 1-based col
    for (const line of built.lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  test("handles tiny terminals (40x10) and strips untrusted escapes across dock fields", () => {
    const payload = "\x1b[?1000h\x1b[2J\x1b]52;c;abc\x07\x1b[?1049h";
    const editor = new MultiLineEditor();
    editor.setValue("a".repeat(32));
    const built = buildDockRows(
      makeState({
        profile: `prof${payload}`,
        busy: true,
        activeTool: `tool${payload}`,
        pendingApprovals: [makeApproval({ preview: `cmd ${payload}` })],
      }),
      editor,
      40,
      10,
      plainTheme,
    );
    expect(built.lines.length).toBeLessThanOrEqual(10);
    expect(built.cursorCol).toBeGreaterThanOrEqual(1);
    expect(built.cursorCol).toBeLessThanOrEqual(40);
    const joined = built.lines.join("\n");
    expect(joined).not.toContain("\x1b[?1000h");
    expect(joined).not.toContain("\x1b[?1049h");
    expect(joined).not.toContain("\x1b]52;c;abc\x07");

    // Compact 1-line approval prompt renders even when remaining === 1 (e.g. 5-row dock).
    const tight = buildDockRows(
      makeState({ pendingApprovals: [makeApproval({ id: "ap_tight" })] }),
      new MultiLineEditor(),
      50,
      5,
      plainTheme,
    );
    expect(tight.lines.length).toBeLessThanOrEqual(5);
    expect(tight.lines.join("\n")).toContain("ap_tight");
    expect(tight.lines.join("\n")).toContain("1 Approve / 2 Deny");
  });
});

describe("runTuiChat inline scrollback lifecycle", () => {
  test("never emits alt-screen or mouse tracking, enables/restores Kitty + modifyOtherKeys + paste, handles paste/Shift+Enter/backslash/approval", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "tui-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const receivedPrompts: string[] = [];
    const dispatcher: {
      onEvent?: (event: unknown) => void;
      resolveApproval: (id: string, allow: boolean, source?: string) => { ok: true } | { ok: false; reason: string };
    } = {
      resolveApproval(id: string, allow: boolean, source = "cli") {
        const existing = getApprovalRecord(db, id);
        if (!existing) return { ok: false, reason: "not_found" };
        const updated = resolveApprovalRecord(db, id, allow ? "approved" : "denied", source);
        return updated ? { ok: true } : { ok: false, reason: "already_resolved" };
      },
    };
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => makeFakeRunner((text) => receivedPrompts.push(text)),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
      dispatcher: dispatcher as never,
    });
    const token = "tui-lifecycle-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "tui-test",
        version: "0.2.2",
        executionMode: "gated",
        models: { hub: "gemini-4-hydrogen-low", worker: "gemini-4-argon-medium", judge: "gemini-4-argon-low" },
        telegramEnabled: false,
        projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }],
        getSkillsCount: () => 3,
      },
    });
    const ap1 = createApprovalRecord(db, { id: "ap_card_1", taskId: null, preview: "echo first" });

    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "tui-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      approvalGraceMs: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("╦ ╦╔═╗╦═╗╔═╗╦  ╔╦╗"), 3000);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(ap1.id), 3000);

      const outBeforeExit = tty.getOutput();
      expect(outBeforeExit).toContain("\x1b[?2004h");
      expect(outBeforeExit).toContain("\x1b[>1u");
      expect(outBeforeExit).toContain("\x1b[>4;2m");
      expect(outBeforeExit).not.toContain("\x1b[?1049h");
      expect(outBeforeExit).not.toContain("\x1b[?1000h");
      expect(outBeforeExit).not.toContain("\x1b[?1006h");
      expect(tty.input.rawCalls[0]).toBe(true);

      // Interactive approval card: Arrow Down -> Enter denies ap_card_1.
      tty.input.write("\x1b[B\r");
      await pollUntil(() => getApprovalRecord(db, ap1.id)?.status === "denied", 3000);

      // Second approval: new ID resets selection to 0, pressing Enter approves.
      const task = createTask(db, { projectSlug: "demo", title: "Approval task", body: "b", workflow: "single-pass" });
      const ap2 = createApprovalRecord(db, { id: "ap_card_2", taskId: task.id, preview: "echo second" });
      dispatcher.onEvent?.({
        type: "approval_needed",
        approval: {
          approvalId: ap2.id,
          taskId: ap2.taskId,
          preview: ap2.preview,
          title: "run command",
          createdAt: ap2.createdAt,
        },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(ap2.id), 3000);
      tty.input.write("\r");
      await pollUntil(() => getApprovalRecord(db, ap2.id)?.status === "approved", 3000);

      // Third approval: "1" approves immediately; fourth: "2" denies immediately; fifth: Esc denies.
      const ap3 = createApprovalRecord(db, { id: "ap_card_3", taskId: null, preview: "echo three" });
      dispatcher.onEvent?.({
        type: "approval_needed",
        approval: { approvalId: ap3.id, taskId: null, preview: ap3.preview, title: "cmd", createdAt: ap3.createdAt },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(ap3.id), 3000);
      tty.input.write("1");
      await pollUntil(() => getApprovalRecord(db, ap3.id)?.status === "approved", 3000);

      const ap4 = createApprovalRecord(db, { id: "ap_card_4", taskId: null, preview: "echo four" });
      dispatcher.onEvent?.({
        type: "approval_needed",
        approval: { approvalId: ap4.id, taskId: null, preview: ap4.preview, title: "cmd", createdAt: ap4.createdAt },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(ap4.id), 3000);
      tty.input.write("\x1b");
      await pollUntil(() => getApprovalRecord(db, ap4.id)?.status === "denied", 3000);

      // Alt+Y works even when composer already has text.
      const ap5 = createApprovalRecord(db, { id: "ap_card_5", taskId: null, preview: "echo five" });
      dispatcher.onEvent?.({
        type: "approval_needed",
        approval: { approvalId: ap5.id, taskId: null, preview: ap5.preview, title: "cmd", createdAt: ap5.createdAt },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(ap5.id), 3000);
      tty.input.write("draft\x1by");
      await pollUntil(() => getApprovalRecord(db, ap5.id)?.status === "approved", 3000);
      tty.input.write("\x03"); // clear "draft"

      // Multi-line bracketed paste followed by Enter sends 1 message.
      tty.input.write("\x1b[200~line one\nline two\x1b[201~\r");
      await pollUntil(() => receivedPrompts.length === 1, 3000);
      expect(receivedPrompts[0]).toBe("line one\nline two");

      // Shift+Enter (Kitty CSI u) + odd backslash continuation insert newlines; even \\ submits.
      tty.input.write("partA\x1b[13;2upartB\\\rpartC\r");
      await pollUntil(() => receivedPrompts.length === 2, 3000);
      expect(receivedPrompts[1]).toBe("partA\npartB\npartC");

      tty.input.write("escaped\\\\\r");
      await pollUntil(() => receivedPrompts.length === 3, 3000);
      expect(receivedPrompts[2]).toBe("escaped\\\\");

      // SIGWINCH resize safety (shrink terminal abruptly) and assert frame fits new width/rows.
      tty.output.columns = 45;
      tty.output.rows = 12;
      tty.output.emit("resize");
      await new Promise((r) => setTimeout(r, 40));
      const resizedFrame = tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h"));
      const afterClear = resizedFrame.slice(resizedFrame.indexOf("\r\x1b[J") + 4);
      const colMatch = [...afterClear.matchAll(/\x1b\[(\d+)G/g)].at(-1);
      expect(colMatch).toBeDefined();
      const resizedCol = Number(colMatch![1]);
      expect(resizedCol).toBeGreaterThanOrEqual(1);
      expect(resizedCol).toBeLessThanOrEqual(45);
      const dockBody = afterClear.replace(/\x1b\[\d+A|\x1b\[\d+G|\x1b\[\?25h|\x1b\[\?2026l/g, "");
      const dockLines = dockBody.split("\n");
      expect(dockLines.length).toBeLessThanOrEqual(12);
      for (const line of dockLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(45);
      }

      tty.input.write("/exit\r");
      const code = await runPromise;
      expect(code).toBe(CHAT_EXIT_OK);

      const fullOut = tty.getOutput();
      expect(fullOut).toContain("\x1b[<u");
      expect(fullOut).toContain("\x1b[>4;0m");
      expect(fullOut).toContain("\x1b[?2004l");
      expect(fullOut).toContain("\x1b[?25h");
      expect(fullOut).not.toContain("\x1b[?1049h");
      expect(fullOut).not.toContain("\x1b[?1049l");
      expect(tty.input.rawCalls[tty.input.rawCalls.length - 1]).toBe(false);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("restores keyboard protocols, paste, cursor, and rawMode on first-connect failure without alt-screen exit", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const closedPort = probe.port ?? 0;
    probe.stop(true);

    const tty = createFakeTty(80, 24);
    const code = await runTuiChat({
      port: closedPort,
      token: "unused-token",
      profile: "fail-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    expect(code).toBe(CHAT_EXIT_DISCONNECTED);
    expect(tty.input.rawCalls).toContain(true);
    expect(tty.input.rawCalls[tty.input.rawCalls.length - 1]).toBe(false);
    const out = tty.getOutput();
    expect(out).toContain("\x1b[<u");
    expect(out).toContain("\x1b[>4;0m");
    expect(out).toContain("\x1b[?2004l");
    expect(out).toContain("\x1b[?25h");
    expect(out).not.toContain("\x1b[?1049h");
    expect(out).not.toContain("\x1b[?1049l");
  });

  test("startup prints banner + recent history divider + tail history and deduplicates racing live messages", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "history-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    appendMessage(db, { taskId: null, role: "user", source: "telegram", content: "hist-user" });
    appendMessage(db, { taskId: null, role: "assistant", source: "system", content: "hist-reply" });

    const token = "tui-history-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const origFetch = globalThis.fetch;
    let releaseHistory: () => void = () => {};
    let historyHitResolve: () => void = () => {};
    const historyHit = new Promise<void>((r) => {
      historyHitResolve = r;
    });
    const historyGate = new Promise<void>((r) => {
      releaseHistory = r;
    });
    let liveMsgForReplay: { id: number; taskId: null; role: string; source: string; content: string } | null = null;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/messages")) {
        fetchedUrls.push(url);
        const res = await origFetch(input, init);
        const body = (await res.json()) as {
          messages: { id: number; taskId: null; role: string; source: string; content: string }[];
        };
        historyHitResolve();
        await historyGate;
        if (liveMsgForReplay !== null) body.messages.push(liveMsgForReplay);
        return new Response(JSON.stringify(body), {
          status: res.status,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "history-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await historyHit;
      const live = orch.postSystemMessage("live-during-fetch", { media: false });
      liveMsgForReplay = { id: live.id, taskId: null, role: live.role, source: live.source, content: live.content };
      releaseHistory();
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("live-during-fetch"), 3000);

      const plain = stripAnsi(tty.getOutput());
      const idxBanner = plain.indexOf("╦ ╦╔═╗");
      const idxDivider = plain.indexOf("─── recent history ───");
      const idxUser = plain.indexOf("hist-user");
      const idxReply = plain.indexOf("hist-reply");
      const idxLive = plain.indexOf("live-during-fetch");
      expect(fetchedUrls).toEqual([`http://127.0.0.1:${handle.port}/api/messages?tail=1&limit=30`]);
      expect(idxBanner).toBeGreaterThanOrEqual(0);
      expect(idxDivider).toBeGreaterThan(idxBanner);
      expect(idxUser).toBeGreaterThan(idxDivider);
      expect(idxReply).toBeGreaterThan(idxUser);
      expect(idxLive).toBeGreaterThan(idxReply);
      expect(plain).not.toContain("You\n");
      expect(plain).not.toContain("Herald\n");
      // The live message must appear only once in committed scrollback output (before dock cursor-up).
      expect(plain.split("live-during-fetch").length - 1).toBe(1);

      tty.input.write("/exit\r");
      await runPromise;
    } finally {
      globalThis.fetch = origFetch;
      releaseHistory();
      await handle.close();
      db.close();
    }
  });

  test("local commands: /tasks, /ui (no token leak), /status, /copy (skips notices), /clear, /slash picker, Ctrl+O", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "local-cmd-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_tools",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId, _text, opts) => {
          for (let i = 1; i <= 4; i += 1) {
            opts?.onEvent?.({
              type: "tool_call",
              sessionId,
              update: "tool_call",
              toolCall: { toolCallId: `tc_${i}`, title: `step-${i}-detail`, status: "in_progress", paths: [] },
            });
            opts?.onEvent?.({
              type: "tool_call",
              sessionId,
              update: "tool_call_update",
              toolCall: { toolCallId: `tc_${i}`, title: `step-${i}-detail`, status: "completed", paths: [] },
            });
          }
          return {
            sessionId,
            stopReason: "end_turn",
            text: "real assistant reply",
            cancelled: false,
          };
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });

    const task = createTask(db, { projectSlug: "demo", title: "Ship inline TUI", body: "details", workflow: "single-pass" });
    appendMessage(db, { taskId: null, role: "assistant", source: "cli", content: "first-real-reply" });
    appendMessage(db, { taskId: task.id, role: "assistant", source: "system", content: `▶ Task ${task.id} started` });
    appendMessage(db, { taskId: null, role: "assistant", source: "system", content: `Task ${task.id} done` });

    const token = "super+secret/token=999";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "local-cmd-test",
        version: "0.2.2",
        executionMode: "direct",
        models: { hub: "gemini-4-hydrogen-low", worker: "gemini-4-argon-medium", judge: "gemini-4-argon-low" },
        telegramEnabled: true,
        projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }],
        getSkillsCount: () => 5,
        mcpCount: 3,
      },
    });

    const openedUrls: string[] = [];
    const copiedTexts: string[] = [];
    const tty = createFakeTty(84, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "local-cmd-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      openUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
      copyText: async (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("first-real-reply"), 3000);
      expect(stripAnsi(tty.getOutput())).toContain("MCP 3");

      // /copy must skip Kanban notices and copy "first-real-reply".
      tty.input.write("/copy\r");
      await pollUntil(() => copiedTexts.length === 1, 3000);
      expect(copiedTexts).toEqual(["first-real-reply"]);

      // /tasks (including trailing whitespace) opens local bordered renderTasksCard (never daemon fallback).
      tty.input.write("/tasks \r");
      await pollUntil(() => {
        const plain = stripAnsi(tty.getOutput());
        return plain.includes("╭─ ◆ Tasks") && plain.includes("Ship inline TUI");
      }, 3000);
      expect(stripAnsi(tty.getOutput())).not.toContain("Unknown command");

      // /ui calls openUrl with encoded hash token and NEVER leaks token in output.
      tty.input.write("/ui\r");
      await pollUntil(() => openedUrls.length === 1, 3000);
      expect(openedUrls).toEqual([`http://127.0.0.1:${handle.port}/#token=${encodeURIComponent(token)}`]);
      expect(tty.getOutput()).not.toContain(token);
      expect(tty.getOutput()).not.toContain(encodeURIComponent(token));

      // Slash palette: typing /stat + Tab completes to /status, Enter reprints banner.
      const bannersBefore = (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length;
      tty.input.write("/stat\t\r");
      await pollUntil(() => (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length > bannersBefore, 3000);

      // /clear clears screen with \x1b[2J\x1b[H and reprints banner.
      const bannersBeforeClear = (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length;
      tty.input.write("/clear\r");
      await pollUntil(() => (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length > bannersBeforeClear, 3000);
      expect(tty.getOutput()).toContain("\x1b[2J\x1b[H");

      // Esc dismisses slash palette (verify palette row appears then disappears).
      tty.input.write("/");
      await pollUntil(
        () => stripAnsi(tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h"))).includes("Show Kanban board summary"),
        3000,
      );
      tty.input.write("\x1b");
      await pollUntil(
        () => !stripAnsi(tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h"))).includes("Show Kanban board summary"),
        3000,
      );
      tty.input.write("\x03"); // clear "/" draft

      // Slash picker ↑/↓ + Enter on needsArgs command (/search) completes with trailing space instead of sending.
      tty.input.write("/s\x1b[B\x1b[B\x1b[B\r");
      await new Promise((r) => setTimeout(r, 40));
      expect(stripAnsi(tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h")))).toContain("/search ");
      tty.input.write("\x03"); // clear "/search "

      // >3 tool calls collapse initially, then Ctrl+O reprints expanded details for last turn.
      tty.input.write("hello-tools\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("4 tool calls"), 3000);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("real assistant reply"), 3000);
      const beforeExpand = stripAnsi(tty.getOutput());
      expect(beforeExpand).toContain("Ctrl+O to expand");
      tty.input.write("\x0f");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("step-4-detail"), 3000);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("/clear cancels pending turn_error grace timer and Ctrl+L preserves in-flight turn", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "clear-ctrl-l-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    let releaseTurn: () => void = () => {};
    let turnStartedResolve: () => void = () => {};
    let turnStarted = new Promise<void>((r) => {
      turnStartedResolve = r;
    });
    let mode: "error" | "slow" = "error";
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_err",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId, _text, opts) => {
          if (mode === "error") throw new Error("boom-after-clear");
          opts?.onEvent?.({ type: "text_delta", sessionId, text: "mid-turn-chunk" });
          turnStartedResolve();
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          return { sessionId, stopReason: "end_turn", text: "survived-ctrl-l", cancelled: false };
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-clear-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "clear-ctrl-l-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      let sawTurnError = false;
      const unsub = orch.subscribe((ev) => {
        if (ev.type === "turn_error") sawTurnError = true;
      });
      try {
        void orch.handleUserMessage("telegram", "trigger-error");
        await pollUntil(() => sawTurnError, 2000);
        tty.input.write("/clear\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(stripAnsi(tty.getOutput())).not.toContain("boom-after-clear");
      } finally {
        unsub();
      }

      // Ctrl+L mid-turn clears/reprints banner without cancelling the in-flight turn.
      mode = "slow";
      turnStarted = new Promise<void>((r) => {
        turnStartedResolve = r;
      });
      const bannersBeforeCtrlL = (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length;
      void orch.handleUserMessage("telegram", "slow-turn");
      await turnStarted;
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("mid-turn-chunk"), 3000);
      tty.input.write("\x0c");
      await pollUntil(() => (stripAnsi(tty.getOutput()).match(/╦ ╦╔═╗/g) ?? []).length > bannersBeforeCtrlL, 3000);
      releaseTurn();
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("survived-ctrl-l"), 3000);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      releaseTurn();
      await handle.close();
      db.close();
    }
  });

  test("startup banner prints after 400ms fallback when /api/status and /api/messages hang", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "slow-start",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-slow-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const origFetch = globalThis.fetch;
    let releaseAll: () => void = () => {};
    const hold = new Promise<void>((r) => {
      releaseAll = r;
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/status") || url.includes("/api/messages")) {
        await hold;
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "slow-start",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("╦ ╦╔═╗"), 1500);
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      releaseAll();
      globalThis.fetch = origFetch;
      await handle.close();
      db.close();
    }
  });

  test("preserves staged attachments and skips phantom user item when disconnected", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "herald-tui-attach-"));
    const filePath = join(tmpDir, "note.txt");
    writeFileSync(filePath, "hello attachment");

    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "attach-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-attach-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "attach-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 5_000,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      tty.input.write(`/attach ${filePath}\r`);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("📎1"), 3000);

      await handle.close();
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("○ reconnecting"), 3000);

      tty.input.write("unsent-offline-msg\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("(not connected)"), 3000);

      const latestFrame = tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h"));
      const plain = stripAnsi(latestFrame);
      expect(plain).toContain("📎1");
      expect(plain).not.toContain("unsent-offline-msg");

      tty.input.write("/exit\r");
      await runPromise;
    } finally {
      await handle.close().catch(() => {});
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runCliChat respects plain: true on TTY streams and cmdChat --plain=false enters inline TUI", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const closedPort = probe.port ?? 0;
    probe.stop(true);

    const ttyPlain = createFakeTty(80, 24);
    const codePlain = await runCliChat({
      port: closedPort,
      token: "unused-token",
      plain: true,
      input: ttyPlain.input as unknown as NodeJS.ReadableStream,
      output: ttyPlain.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });
    expect(codePlain).toBe(CHAT_EXIT_DISCONNECTED);
    expect(ttyPlain.getOutput()).not.toContain("\x1b[?1049h");
    expect(ttyPlain.getOutput()).not.toContain("\x1b[>1u");
    expect(ttyPlain.input.rawCalls.length).toBe(0);

    const tmpHome = mkdtempSync(join(tmpdir(), "herald-cli-plain-false-"));
    writeFileSync(join(tmpHome, "daemon.token"), "tok-test\n");
    writeFileSync(
      join(tmpHome, "config.json"),
      JSON.stringify({
        profile: "plain-false-test",
        wsPort: closedPort,
        projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
      }),
    );

    const tty = createFakeTty(80, 24);
    const stderr = new PassThrough();
    try {
      const code = await runCli(["--home", tmpHome, "chat", "--plain=false"], {
        stdin: tty.input as unknown as NodeJS.ReadableStream,
        stdout: tty.output as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        env: {},
        isTTY: true,
      });
      expect(code).toBe(CHAT_EXIT_DISCONNECTED);
      expect(tty.getOutput()).toContain("\x1b[>1u");
      expect(tty.getOutput()).not.toContain("\x1b[?1049h");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("/exit disables raw mode, pauses stdin, and calls unref on input", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "exit-cleanup-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-exit-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "exit-cleanup-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
      expect(tty.input.isRaw).toBe(false);
      expect(tty.input.pauseCalls).toBeGreaterThan(0);
      expect(tty.input.isPaused()).toBe(true);
      expect(tty.input.unrefCalls).toBeGreaterThan(0);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("catalog includes /task and footer displays live worker phase/tool", () => {
    const entry = TUI_COMMAND_CATALOG.find((c) => c.cmd === "/task");
    expect(entry).toBeDefined();
    expect(entry?.needsArgs).toBe(true);

    const dock = buildDockRows(
      makeState({
        busy: false,
        activeTasks: [
          {
            id: "ESM-17135",
            title: "Fix checkout flow",
            projectSlug: "demo",
            startedAt: 1000,
            phase: "worker",
            lastTool: "bun test",
            lastActivityAt: 1072,
          },
        ],
      }),
      new MultiLineEditor(),
      100,
      24,
      plainTheme,
      { nowMs: 1_072_000 },
    );
    const footer = stripAnsi(dock.lines[dock.lines.length - 1] ?? "");
    expect(footer).toContain("ESM-17135");
    expect(footer).toContain("worker");
    expect(footer).toContain("bun test");
  });

  test("/task watch streams live task_activity, auto-clears on done, and /task unwatch clears watch", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "watch-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const task = createTask(db, {
      title: "Watched task",
      body: "",
      projectSlug: "demo",
      workflow: "gated",
    });
    const activity = [
      { taskId: task.id, phase: "worker" as const, kind: "tool_call" as const, summary: "initial check", timestamp: 1000 },
    ];
    const token = "tui-watch-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      getTaskActivity: (id) => (id === task.id ? [...activity] : []),
    });
    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "watch-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      tty.input.write(`/task watch ${task.id}\r`);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("initial check"), 3000);
      expect(stripAnsi(tty.getOutput())).toContain(`watching ${task.id}`);

      // Emit a live task_activity event via orchestrator (forwarder).
      (orch as unknown as { emit: (e: unknown) => void }).emit({
        type: "task_activity",
        activity: {
          taskId: task.id,
          phase: "worker",
          kind: "tool_call",
          summary: "running bun test",
          timestamp: 1005,
        },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("running bun test"), 3000);

      // Unwatch clears watch so subsequent events are not printed.
      tty.input.write("/task unwatch\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(`stopped watching ${task.id}`), 3000);
      (orch as unknown as { emit: (e: unknown) => void }).emit({
        type: "task_activity",
        activity: {
          taskId: task.id,
          phase: "worker",
          kind: "tool_call",
          summary: "should not appear after unwatch",
          timestamp: 1010,
        },
      });

      // Re-watch and auto-clear on done.
      tty.input.write(`/task watch ${task.id}\r`);
      await pollUntil(
        () => stripAnsi(tty.getOutput()).split(`watching ${task.id} (/task unwatch to stop)`).length >= 3,
        3000,
      );
      (orch as unknown as { emit: (e: unknown) => void }).emit({
        type: "task_activity",
        activity: {
          taskId: task.id,
          phase: "done",
          kind: "stage",
          summary: "Task done",
          timestamp: 1015,
        },
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Task done"), 3000);
      expect(stripAnsi(tty.getOutput())).not.toContain("should not appear after unwatch");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("bracketed paste of an existing image auto-stages attachment and Enter sends it without Unknown command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-tui-paste-img-"));
    const pngPath = join(dir, "pasted.png");
    writeFileSync(
      pngPath,
      Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
      ]),
    );
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "paste-img-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const receivedPrompts: unknown[] = [];
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_img",
          agentCapabilities: { promptCapabilities: { image: true } },
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: { promptCapabilities: { image: true } },
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId, prompt) => {
          receivedPrompts.push(prompt);
          return { sessionId, stopReason: "end_turn", text: "got image", cancelled: false };
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: dir,
    });
    const token = "tui-paste-img-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(80, 24);
    const prevEnv = process.env.HERALD_TUI_IMAGES;
    process.env.HERALD_TUI_IMAGES = "kitty";
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      input: tty.input,
      output: tty.output,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      // Bracketed paste of the PNG path should auto-stage it instead of typing it as a slash command.
      tty.input.write(`\x1b[200~${pngPath}\x1b[201~`);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("attached: pasted.png"), 3000);
      // Press Enter with empty editor to send the staged image attachment.
      tty.input.write("\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("got image"), 3000);

      expect(stripAnsi(tty.getOutput())).not.toContain("Unknown command");
      expect(receivedPrompts.length).toBe(1);
      // User image inline Kitty preview emitted to scrollback.
      expect(tty.getOutput()).toContain("\x1b_Gf=100,a=T,q=2,");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      if (prevEnv === undefined) delete process.env.HERALD_TUI_IMAGES;
      else process.env.HERALD_TUI_IMAGES = prevEnv;
      await handle.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("local /usage shows immediate checking spinner, deduplicates repeat calls, and renders bordered Quota Card", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "usage-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    let usageCalls = 0;
    let releaseUsage!: () => void;
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => {
        throw new Error("should not spawn ACP for /usage");
      },
    });
    const token = "tui-usage-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      getUsage: async () => {
        usageCalls += 1;
        await new Promise<void>((resolve) => {
          releaseUsage = resolve;
        });
        return {
          ok: true,
          fetchedAt: Date.now(),
          entries: [
            {
              group: "Gemini Models",
              window: "Five Hour Limit Remaining",
              windowKind: "five_hour",
              remainingPercent: 60,
              resetAt: "2026-12-28T22:53:13Z",
            },
            {
              group: "Gemini Models",
              window: "Weekly Limit Remaining",
              windowKind: "weekly",
              remainingPercent: 55,
              resetAt: "2026-12-30T13:55:21Z",
            },
          ],
          raw: "Gemini Models\tFive Hour Limit Remaining\t60%\t2026-12-28T22:53:13Z",
        };
      },
    });
    const tty = createFakeTty(86, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      input: tty.input,
      output: tty.output,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      tty.input.write("/usage\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Checking quota"), 3000);
      // Typing /usage a second time while in-flight must not trigger a duplicate fetch.
      tty.input.write("/usage\r");
      await new Promise((r) => setTimeout(r, 30));
      expect(usageCalls).toBe(1);

      releaseUsage();
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Antigravity Quota"), 3000);
      const plain = stripAnsi(tty.getOutput());
      expect(plain).toContain("Gemini Models");
      expect(plain).toContain("5-hour");
      expect(plain).toContain("Weekly");
      expect(plain).toContain("60%");
      expect(plain).toContain("55%");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("TUI v3: /permissions & /model arrow pickers, Ctrl+V clipboard paste, Esc attachment clear, /help card, and shortened tool paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-tui-v3-"));
    const clipPng = join(dir, "clip.png");
    writeFileSync(
      clipPng,
      Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
      ]),
    );
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "tui-v3-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    let currentMode: "auto" | "workspace" | "supervised-shell" | "strict" = "workspace";
    let currentHubModel = "";
    let currentMaxInProgress = 1;
    let currentQuotaFloorPct = 0;
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => {
        throw new Error("no ACP needed");
      },
    });
    const token = "tui-v3-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "tui-v3-test",
        version: "0.5.2",
        executionMode: "gated",
        maxInProgress: currentMaxInProgress,
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
        skills: [{ name: "morning-letter", description: "Use when writing morning plan", scope: "profile" }],
      },
      api: {
        getConfigSnapshot: () => ({
          profile: "tui-v3-test",
          version: "0.5.2",
          executionMode: "gated",
          runtime: { maxInProgress: currentMaxInProgress, quotaFloorPct: currentQuotaFloorPct },
          models: {
            hub: currentHubModel,
            worker: "",
            complexWorker: "",
            workerFallback: [],
            judge: "",
            reflector: "",
            curator: "",
          },
          availableModels: ["model-alpha", "model-beta"],
          guardrails: {
            ...config.guardrails,
            mode: currentMode,
          },
          projects: [],
          mcpServers: [],
          skillsEnabled: true,
        }),
        patchConfig: async (patch) => {
          if (patch.guardrailsMode) currentMode = patch.guardrailsMode;
          if (patch.maxInProgress !== undefined) currentMaxInProgress = patch.maxInProgress;
          if (patch.quotaFloorPct !== undefined) currentQuotaFloorPct = patch.quotaFloorPct;
          if (patch.models?.hub !== undefined) currentHubModel = patch.models.hub;
          return {
            ok: true,
            liveModelApplied: false,
            config: {
              profile: "tui-v3-test",
              version: "0.5.2",
              executionMode: "gated",
              runtime: { maxInProgress: currentMaxInProgress, quotaFloorPct: currentQuotaFloorPct },
              models: {
                hub: currentHubModel,
                worker: "",
                complexWorker: "",
                workerFallback: [],
                judge: "",
                reflector: "",
                curator: "",
              },
              availableModels: ["model-alpha", "model-beta"],
              guardrails: {
                ...config.guardrails,
                mode: currentMode,
              },
              projects: [],
              mcpServers: [],
              skillsEnabled: true,
            },
            reload: { ok: true, reloaded: ["config"], mcpCount: 0, projectCount: 0, cron: { ok: true, count: 0 } },
          };
        },
      },
    });

    const tty = createFakeTty(92, 26);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      input: tty.input,
      output: tty.output,
      pasteClipboardImage: async () => clipPng,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● tui-v3-test"), 3000);

      // 1. /help renders bordered Herald Help card
      tty.input.write("/help\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Herald Help"), 3000);
      expect(stripAnsi(tty.getOutput())).toContain("/permissions");

      // 2. /model opens interactive picker -> Down -> Enter picks model-alpha
      tty.input.write("/model\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Select Hub Model"), 3000);
      tty.input.write("\x1b[B\r"); // Down to model-alpha, then Enter
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("hub model set to model-alpha"), 3000);
      expect(currentHubModel).toBe("model-alpha");

      // 3. /permissions opens interactive picker -> Up (from workspace to auto) -> Enter
      tty.input.write("/permissions\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Select Permission Mode"), 3000);
      tty.input.write("\x1b[A\r"); // Up to auto, then Enter
      await pollUntil(() => stripAnsi(tty.getOutput()).includes('permission mode set to "auto"'), 3000);
      expect(String(currentMode)).toBe("auto");

      // 4. Ctrl+V pastes clipboard image and shows filename chip; Esc clears staged attachments
      tty.input.write("\x16");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("clip.png"), 3000);
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("cleared staged attachments"), 3000);

      // 5. /parallel 3 updates maxInProgress via PATCH /api/config
      tty.input.write("/parallel 3\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("max parallel tasks set to 3"), 3000);
      expect(currentMaxInProgress).toBe(3);

      // 5b. /quota-floor displays current, rejects >95, and updates via PATCH /api/config
      tty.input.write("/quota-floor\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("quota floor: disabled (0%)"), 3000);
      tty.input.write("/quota-floor 99\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("invalid quota floor \"99\""), 3000);
      tty.input.write("/quota-floor 25\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("quota floor set to 25%"), 3000);
      expect(currentQuotaFloorPct).toBe(25);

      // 6. Ctrl+O gives unmistakable feedback even before any tool call runs, and Kitty Russian Ctrl+O works
      tty.input.write("\x1b[1097::111;5u");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("tool details: expanded"), 3000);

      // 7. Skill autocomplete lists active skills from /api/status
      const skillMatches = matchSlashCommandEntries("/morn", [
        { name: "morning-letter", description: "Use when writing morning plan", scope: "profile" },
      ]);
      expect(skillMatches.map((m) => m.cmd)).toEqual(["/morning-letter"]);
      expect(skillMatches[0]?.isSkill).toBe(true);

      // 8. Tool call summary simplifies ugly ../../Shared/... paths
      expect(formatToolCallSummary({ toolCallId: "t1", title: "File ../../Shared/agy-hub/src/config.ts" })).toBe(
        "File src/config.ts",
      );

      // 9. Kitty Ctrl+V and Cyrillic Ctrl+Щ without base-key decode cleanly; seedHistory supports Up/Down
      const parsedKeys: unknown[] = [];
      const kp = createKeyParser((k) => parsedKeys.push(k));
      kp.feed("\x1b[118;5u\x1b[1097;5u");
      kp.dispose();
      expect(parsedKeys).toEqual([
        { type: "ctrl", key: "v" },
        { type: "ctrl", key: "o" },
      ]);
      const histEd = new MultiLineEditor();
      histEd.seedHistory(["first msg", "second msg"]);
      histEd.moveUp();
      expect(histEd.value).toBe("second msg");
      histEd.moveUp();
      expect(histEd.value).toBe("first msg");
      histEd.moveDown();
      expect(histEd.value).toBe("second msg");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formatTerminalTabTitle reflects approval, blocked, busy, and idle states and strips control chars", () => {
    const base = {
      profile: "work\x07\x1b",
      pendingApprovals: [],
      counts: {
        queued: 0,
        in_progress: 0,
        waiting_approval: 0,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
        total: 0,
      },
      activeTasks: [],
    };
    expect(formatTerminalTabTitle(base, false)).toBe("herald · work");
    expect(formatTerminalTabTitle(base, true)).toBe("▶ herald · work");
    expect(formatTerminalTabTitle({ ...base, counts: { ...base.counts, blocked: 2 } }, true)).toBe(
      "⏸ (2) herald · work",
    );
    expect(
      formatTerminalTabTitle(
        {
          ...base,
          counts: { ...base.counts, blocked: 2 },
          pendingApprovals: [
            {
              id: "a_1",
              taskId: "t_1",
              acpSessionId: "s_1",
              toolCallId: "tc_1",
              preview: "ls",
              status: "pending",
              resolvedBy: null,
              createdAt: 1,
              resolvedAt: null,
            },
          ],
        },
        true,
      ),
    ).toBe("⚠ (1) herald · work");
  });

  test("runTuiChat emits OSC 0 tab title + BEL on pending approval and resets title on exit", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "tab-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const dispatcher = {
      onEvent: undefined as undefined | ((event: { type: "approval_needed"; approval: { approvalId: string; taskId: string | null; preview: string; title: string; createdAt: number } }) => void),
      approvals: { hasPending: () => false },
      resolveApproval: (id: string, allow: boolean, source = "cli") => {
        const existing = getApprovalRecord(db, id);
        if (!existing) return { ok: false as const, reason: "not_found" };
        const updated = resolveApprovalRecord(db, id, allow ? "approved" : "denied", source);
        return updated ? { ok: true as const } : { ok: false as const, reason: "already_resolved" };
      },
      getTaskActivity: () => [],
      getActiveTaskSummary: () => null,
      abortTask: () => false,
    };
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      dispatcher: dispatcher as unknown as ConstructorParameters<typeof HubOrchestrator>[0]["dispatcher"],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_tab",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId) => ({ sessionId, stopReason: "end_turn", text: "ok", cancelled: false }),
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-tab-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "tab-test",
        version: "0.5.2",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }],
      },
    });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "tab-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      approvalGraceMs: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● tab-test"), 3000);
      await pollUntil(() => tty.getOutput().includes("\x1b]0;herald · tab-test\x07"), 3000);
      const task = createTask(db, { projectSlug: "demo", title: "need approval", body: "b", workflow: "gated" }, 1);
      const ap = createApprovalRecord(db, { id: "a_tab1", taskId: task.id, preview: "echo hi" });
      dispatcher.onEvent?.({
        type: "approval_needed",
        approval: {
          approvalId: ap.id,
          taskId: ap.taskId,
          preview: ap.preview,
          title: "run cmd",
          createdAt: ap.createdAt,
        },
      });
      await pollUntil(() => tty.getOutput().includes("\x1b]0;⚠ (1) herald · tab-test\x07\x07"), 3000);
      // Newly blocked task also updates tab title and rings BEL (\x07).
      const blockedTask = createTask(db, { projectSlug: "demo", title: "blocked one", body: "b", workflow: "gated" }, 3);
      db.query("UPDATE tasks SET status = 'blocked' WHERE id = ?").run(blockedTask.id);
      tty.input.write("1");
      await pollUntil(() => tty.getOutput().includes("\x1b]0;⏸ (1) herald · tab-test\x07\x07"), 3000);
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
      expect(tty.getOutput()).toContain("\x1b]0;\x07");
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("runTuiChat emits visible queued notice when a message arrives during an active turn", async () => {
    const db = openDatabase(":memory:");
    let releaseTurn: (() => void) | null = null;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let finishFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      finishFirstTurn = resolve;
    });
    let promptCount = 0;
    const orch = new HubOrchestrator({
      db,
      config: appConfigSchema.parse({ profile: "queue-test" }),
      secrets: [],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_q1",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId) => {
          promptCount += 1;
          if (promptCount === 1) {
            releaseTurn?.();
            await firstTurnGate;
          }
          return { sessionId, stopReason: "end_turn", text: `reply ${promptCount}`, cancelled: false };
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-queue-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "queue-test",
        version: "0.6.0",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "queue-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● queue-test"), 3000);
      tty.input.write("first long turn\r");
      await turnStarted;
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("thinking…"), 3000);
      tty.input.write("second queued turn\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("queued (#1 behind active turn"), 3000);
      finishFirstTurn();
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("reply 2"), 3000);
      const outPlain = stripAnsi(tty.getOutput());
      const reply1Idx = outPlain.lastIndexOf("reply 1");
      const secondMsgIdx = outPlain.lastIndexOf("second queued turn");
      expect(reply1Idx).toBeGreaterThan(-1);
      expect(secondMsgIdx).toBeGreaterThan(reply1Idx);
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("double Esc clears input after showing armed hint, and typing disarms it", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "esc-test", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-esc-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "esc-test",
        version: "0.9.0",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });
    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "esc-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● esc-test"), 3000);
      tty.input.write("draft message");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("draft message"), 3000);

      // First Esc arms the clear hint without wiping text.
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Press Esc again to clear input"), 3000);

      // Typing a character cancels the armed state.
      tty.input.write("!");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("draft message!"), 3000);

      // Single Esc again re-arms (does not clear yet).
      let mark = tty.getOutput().length;
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput().slice(mark)).includes("Press Esc again to clear input"), 3000);

      // Second Esc clears the editor input completely.
      mark = tty.getOutput().length;
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput().slice(mark)).includes("/help"), 3000);
      expect(stripAnsi(tty.getOutput().slice(mark))).not.toContain("draft message!");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("Ctrl+R records voice, transcribes via /api/voice/transcribe, inserts into editor, and Esc cancels", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "voice-tui", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-voice-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      api: {
        getVoiceStatus: () => ({ enabled: true, available: true, backend: "mock", autoSend: false }),
        transcribeVoice: async () => ({ ok: true, text: "Ship the feature", backend: "mock" }),
      },
      meta: {
        profile: "voice-tui",
        version: "0.9.1",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });
    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "voice-tui",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      recordVoice: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: true, audioBytes: new Uint8Array([1, 2, 3, 4]), mimeType: "audio/wav", fileName: "voice.wav" };
      },
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● voice-tui"), 3000);

      // Start & cancel with Esc
      tty.input.write("\x12"); // Ctrl+R
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Recording"), 3000);
      tty.input.write("\x1b"); // Esc cancels
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("voice recording cancelled"), 3000);

      // Start & stop with Ctrl+R -> transcribes and fills composer
      tty.input.write("\x12");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Recording"), 3000);
      tty.input.write("\x12");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Ship the feature"), 3000);

      // Clear transcribed text with double Esc before running /exit
      let mark = tty.getOutput().length;
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput().slice(mark)).includes("Press Esc again to clear input"), 3000);
      mark = tty.getOutput().length;
      tty.input.write("\x1b");
      await pollUntil(() => stripAnsi(tty.getOutput().slice(mark)).includes("Ctrl+R voice · /help"), 3000);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("buildDockRows stays within maxDockRows when streaming and queued messages are both active", () => {
    const editor = new MultiLineEditor();
    const state: TuiState = {
      profile: "work",
      connected: true,
      reconnecting: false,
      reconnectDelayMs: 0,
      telegramEnabled: false,
      items: [],
      spinnerFrame: 0,
      scrollOffset: 0,
      busy: true,
      activeTool: null,
      queuedCount: 2,
      pendingApprovals: [],
      attachments: [],
      expandedTools: false,
      streamingItem: {
        kind: "assistant",
        content: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"),
      },
      counts: {},
      models: { hub: "gemini", worker: "gemini", judge: "gemini" },
    };
    const dock = buildDockRows(state, editor, 80, 24);
    expect(dock.lines.length).toBeLessThanOrEqual(22);
    expect(dock.cursorRow).toBeGreaterThanOrEqual(0);
    expect(dock.cursorRow).toBeLessThan(dock.lines.length);
  });

  test("gates /voice in slash palette and /help card when voiceAvailable is false", () => {
    expect(matchSlashCommandEntries("/v", [], { voiceAvailable: false }).map((e) => e.cmd)).not.toContain("/voice");
    expect(matchSlashCommandEntries("/v", [], { voiceAvailable: true }).map((e) => e.cmd)).toContain("/voice");

    const hidden = renderHelpCard(100, plainTheme, { voiceAvailable: false }).join("\n");
    expect(hidden).not.toContain("/voice");
    expect(hidden).not.toContain("Ctrl+R");

    const shown = renderHelpCard(100, plainTheme, { voiceAvailable: true }).join("\n");
    expect(shown).toContain("/voice");
    expect(shown).toContain("Ctrl+R");
  });

  test("buildDockRows clamps wide streaming lines to cols", () => {
    const editor = new MultiLineEditor();
    const state = makeState({
      busy: true,
      streamingItem: {
        kind: "assistant",
        streaming: true,
        content: `\`\`\`\n${"x".repeat(120)}\n\`\`\`\n${"  ".repeat(10)}- ${"word".repeat(30)}`,
      },
    });
    const dock = buildDockRows(state, editor, 60, 24, plainTheme);
    expect(dock.lines.length).toBeLessThanOrEqual(22);
    for (const line of dock.lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("runTuiChat wraps dock renders in DECAWM disable/enable and re-enables terminal modes on Ctrl+L", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "decawm-test", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-decawm-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      api: {
        getVoiceStatus: () => ({ enabled: true, available: true, backend: "mock", autoSend: false }),
      },
      meta: {
        profile: "decawm-test",
        version: "0.9.8",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });
    const tty = createFakeTty(80, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "decawm-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      voiceRecordCommand: ["/usr/bin/true", "{file}"],
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● decawm-test"), 3000);
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Ctrl+R voice · /help"), 3000);
      const initialOut = tty.getOutput();
      expect(initialOut).toContain("\x1b[?7l");
      expect(initialOut).toContain("\x1b[?7h");

      const mark = tty.getOutput().length;
      tty.input.write("\x0c"); // Ctrl+L redraw
      await pollUntil(() => tty.getOutput().slice(mark).includes("\x1b[>1u"), 3000);
      const afterCtrlL = tty.getOutput().slice(mark);
      expect(afterCtrlL).toContain("\x1b[?2004h");
      expect(afterCtrlL).toContain("\x1b[>1u");

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("formatVersionMismatchNotice and runTuiChat warn when daemon version differs from CLI version", async () => {
    expect(formatVersionMismatchNotice("0.9.11", "0.9.11")).toBeNull();
    expect(formatVersionMismatchNotice("", "0.9.11")).toBeNull();
    expect(formatVersionMismatchNotice(undefined, "0.9.11")).toBeNull();
    expect(formatVersionMismatchNotice("0.9.10", "0.9.11")).toBe(
      "⏸ Daemon is running v0.9.10, while CLI is v0.9.11 · run: herald service install",
    );

    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "ver-mismatch", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-version-mismatch-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "ver-mismatch",
        version: "0.0.1-old",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });
    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "ver-mismatch",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Daemon is running v0.0.1-old"), 3000);
      expect(stripAnsi(tty.getOutput())).toContain("herald service install");
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("runTuiChat supports /sandbox and /budget slash commands via /api/config", async () => {
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/sandbox")).toBe(true);
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/budget")).toBe(true);

    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "sb-budget", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const patches: Array<Record<string, unknown>> = [];
    let sandboxMode: "off" | "os" = "off";
    let maxTasksPerDay = 0;
    let preventSleep: "off" | "while-busy" | "always" = "off";
    const token = "tui-sb-budget-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "sb-budget",
        version: "0.12.0",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
      api: {
        getConfigSnapshot: () => ({
          profile: "sb-budget",
          version: "0.12.0",
          executionMode: "gated",
          runtime: { maxInProgress: 1, maxTasksPerDay, tasksStartedToday: 3, quotaFloorPct: 0, preventSleep, sleepInhibitorActive: preventSleep === "always", worktreeRetentionHours: 48 },
          models: cfg.models,
          availableModels: [],
          guardrails: { ...cfg.guardrails, sandbox: sandboxMode },
          projects: [],
          mcpServers: [],
          skillsEnabled: true,
        }),
        patchConfig: async (patch) => {
          patches.push(patch as Record<string, unknown>);
          if (patch.guardrailsSandbox) sandboxMode = patch.guardrailsSandbox;
          if (patch.maxTasksPerDay !== undefined) maxTasksPerDay = patch.maxTasksPerDay;
          if (patch.preventSleep !== undefined) preventSleep = patch.preventSleep;
          return {
            ok: true,
            config: {
              profile: "sb-budget",
              version: "0.12.0",
              executionMode: "gated",
              runtime: { maxInProgress: 1, maxTasksPerDay, tasksStartedToday: 3, quotaFloorPct: 0, preventSleep, sleepInhibitorActive: preventSleep === "always", worktreeRetentionHours: 48 },
              models: cfg.models,
              availableModels: [],
              guardrails: { ...cfg.guardrails, sandbox: sandboxMode },
              projects: [],
              mcpServers: [],
              skillsEnabled: true,
            },
            reload: { ok: true, reloaded: [], mcpCount: 0, projectCount: 0, cron: { ok: true, count: 0 } },
          };
        },
      },
    });
    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "sb-budget",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });
    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● sb-budget"), 3000);
      tty.input.write("/sandbox\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("OS sandbox: off"), 3000);
      tty.input.write("/sandbox os\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("OS sandbox set to os"), 3000);
      tty.input.write("/sandbox bad\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes('invalid sandbox mode "bad"'), 3000);
      tty.input.write("/budget\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("unlimited (3 started today)"), 3000);
      tty.input.write("/budget 20\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("daily task budget set to 20/day"), 3000);
      tty.input.write("/budget -5\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes('invalid daily task budget "-5"'), 3000);
      tty.input.write("/sleep\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("sleep prevention: off"), 3000);
      tty.input.write("/sleep always\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("sleep prevention set to always"), 3000);
      tty.input.write("/sleep busy\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("sleep prevention set to while-busy"), 3000);
      tty.input.write("/sleep nope\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes('invalid sleep mode "nope"'), 3000);

      expect(patches).toEqual([
        { guardrailsSandbox: "os" },
        { maxTasksPerDay: 20 },
        { preventSleep: "always" },
        { preventSleep: "while-busy" },
      ]);
      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      db.close();
    }
  });

  test("extractApprovalNoticeId parses worker approval notices cleanly and ignores other text", () => {
    expect(DEFAULT_APPROVAL_GRACE_MS).toBe(400);
    expect(
      extractApprovalNoticeId(
        "Approval needed for Run (foo) (approve: herald task approve a_abc123 / deny: herald task deny a_abc123)",
      ),
    ).toBe("a_abc123");
    expect(extractApprovalNoticeId("Approval needed for deploy (/approve ap_77)")).toBe("ap_77");
    expect(extractApprovalNoticeId("Approval needed for deploy (ap_88)")).toBe("ap_88");
    expect(extractApprovalNoticeId("Task t_1 done")).toBeNull();
    expect(extractApprovalNoticeId("Approval needed for something with no id")).toBeNull();
  });

  test("approval_needed renders immediately and approval_resolved removes card without waiting for /api/status", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "sync-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-sync-token";
    const handle: WsServerHandle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "sync-test",
        version: "0.12.0",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: true,
        projects: [{ slug: "demo", name: "demo", defaultBranch: "main" }],
      },
    });

    // Hold all /api/status requests AFTER initial startup so we prove TUI relies
    // on WS approval_needed / approval_resolved rather than status polling.
    const origFetch = globalThis.fetch;
    let statusCallCount = 0;
    let releaseHeldStatus: () => void = () => {};
    const heldStatus = new Promise<void>((resolve) => {
      releaseHeldStatus = resolve;
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/status")) {
        statusCallCount += 1;
        if (statusCallCount >= 2) {
          await heldStatus;
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const tty = createFakeTty(90, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "sync-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● sync-test"), 3000);
      const pending = orch.approvalBroker.register({
        taskId: null,
        title: "Run shell",
        kind: "tool",
        preview: "git push origin main",
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(pending.approvalId), 2000);
      const latestWithCard = stripAnsi(tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h")));
      expect(latestWithCard).toContain("Approval needed");
      expect(latestWithCard).toContain(pending.approvalId);

      // Resolve externally (e.g. Telegram) while /api/status is held -> card disappears immediately!
      const mark = tty.getOutput().length;
      expect(orch.resolveApproval(pending.approvalId, true, "telegram", "once")).toMatchObject({ ok: true });
      await pollUntil(() => {
        const tail = tty.getOutput().slice(mark);
        const frameIdx = tail.lastIndexOf("\x1b[?2026h");
        if (frameIdx === -1) return false;
        const latest = stripAnsi(tail.slice(frameIdx));
        return !latest.includes("Approval needed") && !latest.includes(pending.approvalId);
      }, 2000);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      releaseHeldStatus();
      globalThis.fetch = origFetch;
      await handle.close();
      await orch.stop();
      db.close();
    }
  });

  test("suppresses stale buffered Approval needed notice after turn completes when already resolved, but keeps pending notice", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "notice-order-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    let turnStartedResolve: () => void = () => {};
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve;
    });
    let releaseTurn: () => void = () => {};
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => ({
        startSession: async (): Promise<StartSessionResult> => ({
          sessionId: "s_notice",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId, _text, opts) => {
          opts?.onEvent?.({ type: "text_delta", sessionId, text: "working..." });
          turnStartedResolve();
          await turnGate;
          return { sessionId, stopReason: "end_turn", text: "turn finished cleanly", cancelled: false };
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-notice-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(90, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "notice-order-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);
      tty.input.write("do work\r");
      await turnStarted;
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("working..."), 2000);

      // Approval 1 arrives during active turn, posts buffered system notice, and is resolved BEFORE turn finishes.
      const resolvedPending = orch.approvalBroker.register({
        taskId: null,
        title: "git push",
        kind: "tool",
        preview: "git push origin feat",
      });
      orch.postSystemMessage(
        `Approval needed for git push (approve: herald task approve ${resolvedPending.approvalId} / deny: herald task deny ${resolvedPending.approvalId})`,
      );
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(resolvedPending.approvalId), 2000);

      // Approval 2 arrives during active turn and stays PENDING when the turn completes.
      const stillPending = orch.approvalBroker.register({
        taskId: null,
        title: "deploy prod",
        kind: "tool",
        preview: "deploy --prod",
      });
      orch.postSystemMessage(
        `Approval needed for deploy prod (approve: herald task approve ${stillPending.approvalId} / deny: herald task deny ${stillPending.approvalId})`,
      );

      // Resolve Approval 1 externally while the turn is still streaming.
      expect(orch.resolveApproval(resolvedPending.approvalId, true, "telegram", "once")).toMatchObject({ ok: true });
      await new Promise((r) => setTimeout(r, 40));

      // Now finish the turn and inspect committed scrollback after the final reply.
      const markBeforeFinish = tty.getOutput().length;
      releaseTurn();
      await pollUntil(() => stripAnsi(tty.getOutput().slice(markBeforeFinish)).includes("turn finished cleanly"), 3000);
      await new Promise((r) => setTimeout(r, 40));

      const afterFinish = stripAnsi(tty.getOutput().slice(markBeforeFinish));
      expect(afterFinish).not.toContain(`herald task approve ${resolvedPending.approvalId}`);
      expect(afterFinish).toContain(`herald task approve ${stillPending.approvalId}`);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      releaseTurn();
      await handle.close();
      await orch.stop();
      db.close();
    }
  });

  test("approval grace window blocks premature Enter/y/1/n/2/Esc and allows them after grace elapses", async () => {
    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "grace-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    let clockSec = 1_700_000_000;
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => makeFakeRunner(),
      cwd: "/tmp/herald-tui-tests",
      now: () => ++clockSec,
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    const token = "tui-grace-token";
    const handle: WsServerHandle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const tty = createFakeTty(90, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "grace-test",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WritableStream,
      maxReconnectAttempts: 0,
      approvalGraceMs: 220,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● default"), 3000);

      // Register two approvals so we also test that the second card gets its own fresh grace window.
      const apFirst = orch.approvalBroker.register({
        taskId: null,
        title: "First command",
        kind: "tool",
        preview: "echo first",
      });
      const apSecond = orch.approvalBroker.register({
        taskId: null,
        title: "Second command",
        kind: "tool",
        preview: "echo second",
      });
      await pollUntil(() => stripAnsi(tty.getOutput()).includes(apSecond.approvalId), 2000);

      // Immediately send bare Enter, y, 1, n, 2, Esc as individual keystrokes within the grace window: must ALL be ignored.
      for (const ch of ["\r", "y", "1", "n", "2", "\x1b"]) {
        tty.input.write(ch);
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 60));
      expect(getApprovalRecord(db, apSecond.approvalId)?.status).toBe("pending");
      expect(getApprovalRecord(db, apFirst.approvalId)?.status).toBe("pending");

      // Wait until the grace window elapses, then press Enter to approve the top card (apSecond).
      await new Promise((r) => setTimeout(r, 220));
      tty.input.write("\r");
      await pollUntil(() => getApprovalRecord(db, apSecond.approvalId)?.status === "approved", 2000);

      // Now apFirst becomes the top active card — an immediate second Enter/y must be blocked by its fresh grace window!
      await pollUntil(() => stripAnsi(tty.getOutput().slice(tty.getOutput().lastIndexOf("\x1b[?2026h"))).includes(apFirst.approvalId), 2000);
      tty.input.write("\r");
      await new Promise((r) => setTimeout(r, 5));
      tty.input.write("y");
      await new Promise((r) => setTimeout(r, 60));
      expect(getApprovalRecord(db, apFirst.approvalId)?.status).toBe("pending");

      // After apFirst's grace window elapses, pressing "y" approves it cleanly.
      await new Promise((r) => setTimeout(r, 220));
      tty.input.write("y");
      await pollUntil(() => getApprovalRecord(db, apFirst.approvalId)?.status === "approved", 2000);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      await orch.stop();
      db.close();
    }
  });

  test("renders role:'system' operational notices cleanly as system strips and /copy ignores them", async () => {
    const { isSystemNotice } = await import("../src/channels/tui-theme");
    expect(isSystemNotice({ role: "system", content: "Any arbitrary operational notice" })).toBe(true);
    expect(isSystemNotice({ role: "assistant", content: "Normal model answer" })).toBe(false);

    const timeoutLines = formatNoticeBlock(
      '⏱ Approval timed out (30s) for "git push" — request denied automatically.',
      80,
      createTheme("none"),
      "system",
    );
    expect(timeoutLines.join("\n")).toContain("⏱ Approval timed out (30s)");

    const geoLines = formatNoticeBlock(
      "⚠ Request blocked by region restrictions (geo-block). Run `herald doctor`.",
      80,
      createTheme("none"),
      "system",
    );
    expect(geoLines.join("\n")).toContain("⚠ Request blocked by region restrictions");

    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({ projects: [{ slug: "demo", paths: ["/tmp/demo"] }] });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: [],
      runnerFactory: () => ({
        startSession: async () => ({
          sessionId: "s_sys",
          agentCapabilities: {} as never,
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId) => ({
          sessionId,
          agentCapabilities: {} as never,
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId) => ({
          sessionId,
          stopReason: "end_turn",
          text: "",
          cancelled: false,
        }),
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-tui-tests",
    });

    appendMessage(db, { taskId: null, role: "assistant", source: "system", content: "keep-this-reply" });
    orch.postSystemMessage("🏁 Wave w5 finished: 2 done, 0 failed, 0 cancelled");

    const token = "tui-system-role-token";
    const handle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const copiedTexts: string[] = [];
    const tty = createFakeTty(84, 24);

    try {
      const runPromise = runTuiChat({
        port: handle.port,
        token,
        profile: "sys-role-test",
        maxReconnectAttempts: 0,
        input: tty.input as unknown as NodeJS.ReadStream,
        output: tty.output as unknown as NodeJS.WriteStream,
        copyText: async (text) => {
          copiedTexts.push(text);
          return true;
        },
      });

      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Wave w5 finished"), 3000);
      // /copy must copy the last real assistant reply, never the newer role:'system' notice.
      tty.input.write("/copy\r");
      await pollUntil(() => copiedTexts.length === 1, 2000);
      expect(copiedTexts).toEqual(["keep-this-reply"]);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      await orch.stop();
      db.close();
    }
  });

  test("TUI registers /update (NO /upgrade), hints /update now on available update, and installs via POST /api/upgrade", async () => {
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/update")).toBe(true);
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/upgrade")).toBe(false);

    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "tui-update", projects: [] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp/herald-tui-tests",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });

    let updateAvailable = false;
    let upgradeCalls = 0;
    const token = "tui-update-token";
    const handle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "tui-update",
        version: "0.19.0",
        executionMode: "gated",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
      api: {
        checkForUpdate: async () => ({
          current: "0.19.0",
          latest: updateAvailable ? "0.20.0" : "0.19.0",
          updateAvailable,
          checkedAt: 1000,
        }),
        runUpgrade: async () => {
          upgradeCalls += 1;
          return {
            ok: true,
            status: "upgraded",
            method: "homebrew",
            current: "0.19.0",
            latest: "0.20.0",
            target: "0.20.0",
            restarted: false,
            restartScheduled: true,
            restartDelayMs: 1500,
            message: "Upgraded herald via Homebrew: v0.19.0 -> v0.20.0.",
          };
        },
      },
    });

    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "tui-update",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WriteStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● tui-update"), 3000);

      // 1. /update when up-to-date
      tty.input.write("/update\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Herald is up to date (v0.19.0)"), 3000);

      // 2. /update when update available -> hints /update now
      updateAvailable = true;
      tty.input.write("/update\r");
      await pollUntil(
        () =>
          stripAnsi(tty.getOutput()).includes("v0.19.0 -> v0.20.0") &&
          stripAnsi(tty.getOutput()).includes("/update now"),
        3000,
      );

      // 3. /update now -> calls POST /api/upgrade and prints restarting notice
      tty.input.write("/update now\r");
      await pollUntil(
        () => stripAnsi(tty.getOutput()).includes("Updating Herald v0.19.0 -> v0.20.0 — restarting daemon…"),
        3000,
      );
      expect(upgradeCalls).toBe(1);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      await orch.stop();
      db.close();
    }
  });

  test("TUI registers /retro and /doctor in TUI_COMMAND_CATALOG and renders hub replies without starting a model turn", async () => {
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/retro")).toBe(true);
    expect(TUI_COMMAND_CATALOG.some((e) => e.cmd === "/doctor")).toBe(true);
    expect(matchSlashCommands("/re")).toEqual(["/retro"]);
    expect(matchSlashCommands("/do")).toEqual(["/doctor"]);

    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "tui-retro-doctor", projects: [] });
    let runnerCalls = 0;
    const secret = "tui_retro_doctor_secret_7788";
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [secret],
      runnerFactory: () => {
        runnerCalls += 1;
        throw new Error("should never spawn runner");
      },
      cwd: "/tmp/herald-tui-tests",
      runRetro: (days) => `📊 Herald retro (last ${days}d) · secret=${secret}`,
      runDoctor: async () => `✅ Herald doctor — all checks healthy (secret=${secret})`,
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });

    const token = "tui-retro-doctor-token";
    const handle = await startWsServer({
      port: 0,
      token,
      orchestrator: orch,
      db,
      meta: {
        profile: "tui-retro-doctor",
        version: "0.23.0",
        executionMode: "single-pass",
        models: { hub: "", worker: "", judge: "" },
        telegramEnabled: false,
        projects: [],
      },
    });

    const tty = createFakeTty(100, 24);
    const runPromise = runTuiChat({
      port: handle.port,
      token,
      profile: "tui-retro-doctor",
      input: tty.input as unknown as NodeJS.ReadableStream,
      output: tty.output as unknown as NodeJS.WriteStream,
      maxReconnectAttempts: 0,
    });

    try {
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("● tui-retro-doctor"), 3000);

      tty.input.write("/retro 14\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Herald retro (last 14d)"), 3000);

      tty.input.write("/retro 99\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Usage: /retro [days]"), 3000);

      tty.input.write("/doctor\r");
      await pollUntil(() => stripAnsi(tty.getOutput()).includes("Herald doctor — all checks healthy"), 3000);

      const rendered = stripAnsi(tty.getOutput());
      expect(rendered).toContain("[REDACTED]");
      expect(rendered).not.toContain(secret);
      expect(runnerCalls).toBe(0);

      tty.input.write("/exit\r");
      expect(await runPromise).toBe(CHAT_EXIT_OK);
    } finally {
      await handle.close();
      await orch.stop();
      db.close();
    }
  });
});
