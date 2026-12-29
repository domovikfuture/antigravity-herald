// Unit tests for src/channels/tui-banner.ts (Hermes welcome banner wide/compact
// layouts, MCP conditional display, /tasks bordered card, and ANSI sanitization).

import { describe, expect, test } from "bun:test";
import type { TaskRecord } from "../src/kanban/state";
import { createTheme } from "../src/channels/tui-theme";
import { stripTerminalEscapes, visibleWidth } from "../src/channels/tui-markdown";
import { renderTasksCard, renderWelcomeBanner, type BannerData } from "../src/channels/tui-banner";

const plainTheme = createTheme("none");
const trueTheme = createTheme("truecolor");

function makeBanner(overrides: Partial<BannerData> = {}): BannerData {
  return {
    profile: "default",
    version: "0.2.2",
    executionMode: "direct",
    hubModel: "gemini-4-hydrogen-low",
    workerModel: "gemini-4-argon-medium",
    telegramEnabled: true,
    skillsCount: 5,
    projectsCount: 2,
    projectNames: ["alpha", "beta"],
    counts: { in_progress: 1, ready: 3, blocked: 1 },
    activeTasks: [
      { id: "t_10", title: "Add markdown tables", projectSlug: "alpha", startedAt: 1000 },
    ],
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecord>): TaskRecord {
  return {
    id: "t_1",
    title: "Sample task",
    body: "",
    projectSlug: "alpha",
    workflow: "single-pass",
    complexity: "normal",
    waveId: null,
    status: "ready",
    priority: 1,
    dependsOn: [],
    acpSessionId: null,
    retryAfter: null,
    failCount: 0,
    resultSummary: null,
    errorText: null,
    workspacePath: null,
    branchName: null,
    baseCommit: null,
    prUrl: null,
    finalDiff: null,
    finalCommits: [],
    worktreePrunedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

describe("renderWelcomeBanner", () => {
  test("wide layout (>= 74 cols) renders rounded box, 3-line HERALD gradient wordmark, and live telemetry", () => {
    const lines = renderWelcomeBanner(makeBanner(), 84, trueTheme, 1252);
    const plain = lines.map((l) => stripTerminalEscapes(l));
    expect(plain[0]!.startsWith("╭")).toBe(true);
    expect(plain[0]!.endsWith("╮")).toBe(true);
    expect(plain[lines.length - 1]!.startsWith("╰")).toBe(true);
    expect(plain[lines.length - 1]!.endsWith("╯")).toBe(true);

    // 3-line ASCII HERALD wordmark must appear with gradient ANSI colors.
    const joined = plain.join("\n");
    expect(joined).toContain("╦ ╦╔═╗╦═╗╔═╗╦  ╔╦╗");
    expect(joined).toContain("╠═╣║╣ ╠╦╝╠═╣║   ║║");
    expect(joined).toContain("╩ ╩╚═╝╩╚═╩ ╩╩═╝═╩╝");
    expect(lines.some((l) => l.includes("38;2;56;189;248"))).toBe(true);
    expect(lines.some((l) => l.includes("38;2;129;140;248"))).toBe(true);

    // Telemetry + elapsed timer on active task (1252 - 1000 = 252s -> 4m 12s).
    expect(joined).toContain("v0.2.2");
    expect(joined).toContain("default");
    expect(joined).toContain("direct");
    expect(joined).toContain("Skills");
    expect(joined).toContain("5");
    expect(joined).toContain("alpha, beta");
    expect(joined).toContain("4m 12s");

    // MCP omitted when mcpCount is undefined.
    expect(joined).not.toContain("MCP");

    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(84);
    }
  });

  test("shows MCP count only when mcpCount is defined and > 0", () => {
    const withZero = renderWelcomeBanner(makeBanner({ mcpCount: 0 }), 84, plainTheme, 1252).join("\n");
    expect(withZero).not.toContain("MCP");

    const withTwo = renderWelcomeBanner(makeBanner({ mcpCount: 2 }), 84, plainTheme, 1252).join("\n");
    expect(withTwo).toContain("MCP 2");

    const compactWithTwo = renderWelcomeBanner(makeBanner({ mcpCount: 3 }), 60, plainTheme, 1252).join("\n");
    expect(compactWithTwo).toContain("MCP 3");
  });

  test("compact layout (< 74 cols) renders a 3-line rounded card without the wide ASCII wordmark", () => {
    const lines = renderWelcomeBanner(makeBanner(), 60, plainTheme, 1252);
    expect(lines.length).toBe(3);
    expect(lines[0]!.startsWith("╭")).toBe(true);
    expect(lines[0]!.endsWith("╮")).toBe(true);
    expect(lines[1]!.startsWith("│")).toBe(true);
    expect(lines[1]!.endsWith("│")).toBe(true);
    expect(lines[2]!.startsWith("╰")).toBe(true);
    expect(lines[2]!.endsWith("╯")).toBe(true);

    const joined = lines.join("\n");
    expect(joined).not.toContain("╦ ╦╔═╗");
    expect(joined).toContain("herald");
    expect(joined).toContain("v0.2.2");
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("sanitizes untrusted ANSI escapes and newlines in all banner fields", () => {
    const lines = renderWelcomeBanner(
      makeBanner({
        profile: "ops\x1b[31m\nspoof",
        version: "0.2.2\x1b]0;evil\x07",
        executionMode: "direct\t\x1b[2J",
        hubModel: "model\x1b[33m-a",
        workerModel: "model\x1b[32m-b",
        projectNames: ["proj\x1b[31mone", "proj\ntwo"],
        activeTasks: [
          {
            id: "t_\x1b[31m1",
            title: "Run\x1b]52;c;bad\x07\njob",
            projectSlug: "p\x1b[2J",
            startedAt: 1000,
          },
        ],
      }),
      80,
      plainTheme,
      1065,
    );
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).toContain("ops");
    expect(joined).toContain("Run");
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });
});

describe("renderTasksCard", () => {
  test("groups In Progress (with elapsed timer), Needs Attention (incl. waiting_approval), and Queue", () => {
    const tasks: TaskRecord[] = [
      makeTask({ id: "t_run", title: "Build renderer", status: "in_progress", startedAt: 1000 }),
      makeTask({ id: "t_wait", title: "Approve deploy", status: "waiting_approval" }),
      makeTask({ id: "t_blk", title: "Waiting API", status: "blocked" }),
      makeTask({ id: "t_fail", title: "Broken test", status: "failed" }),
      makeTask({ id: "t_rdy", title: "Write docs", status: "ready" }),
      makeTask({ id: "t_todo", title: "Cleanup", status: "todo" }),
      makeTask({ id: "t_done", title: "Old finished", status: "done" }),
    ];

    const lines = renderTasksCard(tasks, 80, plainTheme, 1125);
    expect(lines[0]!.startsWith("╭")).toBe(true);
    expect(lines[lines.length - 1]!.startsWith("╰")).toBe(true);

    const idxInProgress = lines.findIndex((l) => l.includes("In Progress"));
    const idxAttention = lines.findIndex((l) => l.includes("Needs Attention"));
    const idxQueue = lines.findIndex((l) => l.includes("Queue"));
    expect(idxInProgress).toBeGreaterThan(0);
    expect(idxAttention).toBeGreaterThan(idxInProgress);
    expect(idxQueue).toBeGreaterThan(idxAttention);

    const joined = lines.join("\n");
    expect(joined).toContain("t_run");
    expect(joined).toContain("2m 05s");
    // waiting_approval must be inside Needs Attention section (between idxAttention and idxQueue)
    const waitIdx = lines.findIndex((l) => l.includes("t_wait"));
    expect(waitIdx).toBeGreaterThan(idxAttention);
    expect(waitIdx).toBeLessThan(idxQueue);
    expect(lines.findIndex((l) => l.includes("t_blk"))).toBeGreaterThan(idxAttention);
    expect(lines.findIndex((l) => l.includes("t_fail"))).toBeGreaterThan(idxAttention);
    expect(lines.findIndex((l) => l.includes("t_rdy"))).toBeGreaterThan(idxQueue);
    expect(lines.findIndex((l) => l.includes("t_todo"))).toBeGreaterThan(idxQueue);
    expect(joined).not.toContain("t_done");

    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  test("caps long task lists with +N more (open /ui for full board)", () => {
    const tasks: TaskRecord[] = [];
    for (let i = 1; i <= 8; i += 1) {
      tasks.push(makeTask({ id: `t_${i}`, title: `Queued item ${i}`, status: "ready" }));
    }
    const lines = renderTasksCard(tasks, 80, plainTheme, 1000);
    const joined = lines.join("\n");
    expect(joined).toContain("+3 more (open /ui for full board)");
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  test("renders clean empty state and sanitizes untrusted task fields", () => {
    const empty = renderTasksCard([], 60, plainTheme, 1000).join("\n");
    expect(empty).toContain("No active or queued tasks");

    const dirty = renderTasksCard(
      [
        makeTask({
          id: "t_\x1b[31m9",
          title: "Fix\x1b]0;bad\x07\ntitle",
          projectSlug: "repo\t\x1b[2J",
          status: "in_progress",
          startedAt: 990,
        }),
      ],
      60,
      plainTheme,
      1000,
    );
    expect(dirty.join("\n")).not.toContain("\x1b");
    expect(dirty.join("\n")).toContain("Fix");
    for (const line of dirty) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("guards narrow widths (< 6 cols) so top border never exceeds boxWidth", () => {
    for (const width of [1, 2, 3, 4, 5, 6]) {
      const bannerLines = renderWelcomeBanner(makeBanner(), width, plainTheme, 1000);
      for (const line of bannerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const taskLines = renderTasksCard([], width, plainTheme, 1000);
      for (const line of taskLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
