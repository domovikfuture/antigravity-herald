// Unit tests for src/channels/tui-theme.ts (color depth detection, Arctic Slate
// & Indigo theme tokens, system notice classification, duration & model helpers).

import { describe, expect, test } from "bun:test";
import {
  createTheme,
  detectColorDepth,
  formatDuration,
  isSystemNotice,
  shortenModelName,
} from "../src/channels/tui-theme";

describe("detectColorDepth", () => {
  test("returns none when NO_COLOR is set (even if COLORTERM says truecolor)", () => {
    expect(detectColorDepth({ NO_COLOR: "1", COLORTERM: "truecolor", TERM: "xterm-256color" })).toBe("none");
    expect(detectColorDepth({ NO_COLOR: "0", COLORTERM: "24bit" })).toBe("none");
  });

  test("ignores empty NO_COLOR per no-color.org convention", () => {
    expect(detectColorDepth({ NO_COLOR: "", COLORTERM: "truecolor" })).toBe("truecolor");
  });

  test("returns none when TERM=dumb", () => {
    expect(detectColorDepth({ TERM: "dumb", COLORTERM: "truecolor" })).toBe("none");
    expect(detectColorDepth({ TERM: "DUMB" })).toBe("none");
  });

  test("returns truecolor when COLORTERM contains truecolor or 24bit", () => {
    expect(detectColorDepth({ COLORTERM: "truecolor", TERM: "xterm-256color" })).toBe("truecolor");
    expect(detectColorDepth({ COLORTERM: "24bit" })).toBe("truecolor");
    expect(detectColorDepth({ COLORTERM: "TrueColor" })).toBe("truecolor");
  });

  test("returns 256 when TERM contains 256color, xterm, or macOS Terminal.app", () => {
    expect(detectColorDepth({ TERM: "xterm-256color" })).toBe("256");
    expect(detectColorDepth({ TERM: "screen-256color" })).toBe("256");
    expect(detectColorDepth({ TERM: "xterm" })).toBe("256");
    expect(detectColorDepth({ TERM_PROGRAM: "Apple_Terminal" })).toBe("256");
  });

  test("falls back to basic16 for unknown minimal terminals", () => {
    expect(detectColorDepth({})).toBe("basic16");
    expect(detectColorDepth({ TERM: "vt100" })).toBe("basic16");
    expect(detectColorDepth({ TERM: "linux" })).toBe("basic16");
  });
});

describe("createTheme", () => {
  test("truecolor keeps native terminal body text and omits user row background tint", () => {
    const theme = createTheme("truecolor");
    expect(theme.depth).toBe("truecolor");
    expect(theme.reset).toBe("\x1b[0m");
    expect(theme.sky("hi")).toBe("\x1b[38;2;56;189;248mhi\x1b[0m");
    expect(theme.indigo("hi")).toBe("\x1b[38;2;129;140;248mhi\x1b[0m");
    expect(theme.muted("hi")).toBe("\x1b[2mhi\x1b[0m");
    expect(theme.border("hi")).toBe("\x1b[2mhi\x1b[0m");
    expect(theme.dim("hi")).toBe("\x1b[2mhi\x1b[0m");
    expect(theme.text("hi")).toBe("hi");
    expect(theme.bright("hi")).toBe("\x1b[1mhi\x1b[0m");
    expect(theme.success("hi")).toBe("\x1b[38;2;34;197;94mhi\x1b[0m");
    expect(theme.warn("hi")).toBe("\x1b[38;2;245;158;11mhi\x1b[0m");
    expect(theme.error("hi")).toBe("\x1b[38;2;239;68;68mhi\x1b[0m");
    expect(theme.bold("hi")).toBe("\x1b[1mhi\x1b[0m");
    expect(theme.userLine("hi")).toBe("hi");
    expect(theme.userLine("hi")).not.toContain("48;");
    expect(theme.wordmarkLine("A", 0)).toContain("38;2;56;189;248");
    expect(theme.wordmarkLine("C", 2)).toContain("38;2;129;140;248");
    expect(theme.wordmarkLine("B", 1)).not.toBe(theme.wordmarkLine("B", 0));
    expect(theme.wordmarkLine("B", 1)).not.toBe(theme.wordmarkLine("B", 2));
  });

  test("256 emits xterm-256 accent codes with native text and no user row background tint", () => {
    const theme = createTheme("256");
    expect(theme.depth).toBe("256");
    expect(theme.sky("hi")).toMatch(/\x1b\[38;5;\d+mhi\x1b\[0m/);
    expect(theme.indigo("hi")).toMatch(/\x1b\[38;5;\d+mhi\x1b\[0m/);
    expect(theme.text("hi")).toBe("hi");
    expect(theme.bright("hi")).toBe("\x1b[1mhi\x1b[0m");
    expect(theme.muted("hi")).toBe("\x1b[2mhi\x1b[0m");
    expect(theme.userLine("hi")).toBe("hi");
    expect(theme.userLine("hi")).not.toContain("48;");
    expect(theme.wordmarkLine("A", 0)).toMatch(/\x1b\[38;5;\d+mA\x1b\[0m/);
  });

  test("basic16 uses standard ANSI colors and omits user row background tint", () => {
    const theme = createTheme("basic16");
    expect(theme.depth).toBe("basic16");
    expect(theme.sky("hi")).toContain("\x1b[");
    expect(theme.userLine("hi")).toBe("hi");
    expect(theme.userLine("hi")).not.toContain("48;");
    expect(theme.sky("hi")).not.toContain("38;2;");
    expect(theme.sky("hi")).not.toContain("38;5;");
  });

  test("none emits zero escape codes for every token", () => {
    const theme = createTheme("none");
    expect(theme.depth).toBe("none");
    expect(theme.reset).toBe("");
    for (const fn of [
      theme.sky,
      theme.indigo,
      theme.muted,
      theme.border,
      theme.dim,
      theme.text,
      theme.bright,
      theme.success,
      theme.warn,
      theme.error,
      theme.bold,
      theme.userLine,
    ]) {
      expect(fn("sample")).toBe("sample");
    }
    expect(theme.wordmarkLine("HERALD", 0)).toBe("HERALD");
    expect(theme.wordmarkLine("HERALD", 1)).toBe("HERALD");
    expect(theme.wordmarkLine("HERALD", 2)).toBe("HERALD");
  });

  test("empty string returns empty string without stray ANSI codes", () => {
    const theme = createTheme("truecolor");
    expect(theme.sky("")).toBe("");
    expect(theme.userLine("")).toBe("");
    expect(theme.bold("")).toBe("");
  });
});

describe("isSystemNotice", () => {
  test("matches when taskId is non-null", () => {
    expect(isSystemNotice({ taskId: "t_123", content: "Task completed cleanly." })).toBe(true);
    expect(isSystemNotice({ taskId: "t_456", content: "Ordinary reply text" })).toBe(true);
  });

  test("matches known notice prefixes after trimming leading whitespace", () => {
    expect(isSystemNotice({ taskId: null, content: "▶ Task t_1 started" })).toBe(true);
    expect(isSystemNotice({ taskId: null, content: "  ⏸ Task t_2 waiting approval" })).toBe(true);
    expect(isSystemNotice({ content: "Task t_3 failed: exit 1" })).toBe(true);
    expect(isSystemNotice({ taskId: null, content: "Recovered 2 stalled tasks" })).toBe(true);
    expect(isSystemNotice({ content: "Quota exhausted; backing off" })).toBe(true);
    expect(isSystemNotice({ taskId: null, content: "Turn failed: timeout" })).toBe(true);
  });

  test("does not match ordinary assistant replies or lookalike words", () => {
    expect(isSystemNotice({ taskId: null, content: "Here is your answer." })).toBe(false);
    expect(isSystemNotice({ content: "Taskforce summary for Q2" })).toBe(false);
    expect(isSystemNotice({ taskId: null, content: "I recovered the config file." })).toBe(false);
    expect(isSystemNotice({ taskId: null, content: "" })).toBe(false);
  });
});

describe("formatDuration", () => {
  test("formats sub-minute, minute, and hour durations cleanly", () => {
    expect(formatDuration(0)).toBe("0.0s");
    expect(formatDuration(-250)).toBe("0.0s");
    expect(formatDuration(Number.NaN)).toBe("0.0s");
    expect(formatDuration(300)).toBe("0.3s");
    expect(formatDuration(12_400)).toBe("12.4s");
    expect(formatDuration(59_950)).toBe("1m 00s");
    expect(formatDuration(252_000)).toBe("4m 12s");
    expect(formatDuration(3_600_000)).toBe("1h 00m");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
  });
});

describe("shortenModelName", () => {
  test("keeps short model names intact and defaults empty model to default", () => {
    expect(shortenModelName("gpt-5", 20)).toBe("gpt-5");
    expect(shortenModelName("gemini-4-hydrogen-low", 24)).toBe("gemini-4-hydrogen-low");
    expect(shortenModelName("", 20)).toBe("default");
    expect(shortenModelName("   ", 20)).toBe("default");
  });

  test("drops family/version or provider prefix when space is tight", () => {
    expect(shortenModelName("gemini-4-hydrogen-low", 16)).toBe("hydrogen-low");
    expect(shortenModelName("provider/claude-3-7-sonnet", 16)).toBe("sonnet");
  });

  test("truncates with ellipsis if still longer than maxLen", () => {
    const out = shortenModelName("super-long-custom-model-identifier-v9", 12);
    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.endsWith("…")).toBe(true);
  });
});
