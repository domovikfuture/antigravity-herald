// Unit tests for src/channels/tui-markdown.ts (ANSI helpers, Markdown styling,
// framed code blocks, blockquotes, lists, and Unicode box-drawn pipe tables).

import { describe, expect, test } from "bun:test";
import { createTheme } from "../src/channels/tui-theme";
import {
  renderMarkdownLines,
  sanitizeSingleLine,
  stripTerminalEscapes,
  truncateAnsi,
  visibleWidth,
  wrapAnsiLine,
} from "../src/channels/tui-markdown";

const plainTheme = createTheme("none");
const trueTheme = createTheme("truecolor");

describe("ANSI sanitization and layout helpers", () => {
  test("stripTerminalEscapes removes CSI, OSC, DCS, bare ESC, and C0 controls while keeping whitespace", () => {
    const input = "ok\x1b[31mred\x1b[0m\x1b]0;title\x07\x1bPignored\x1b\\!\x07\nnext\tcol";
    expect(stripTerminalEscapes(input)).toBe("okred!\nnext\tcol");
  });

  test("sanitizeSingleLine collapses newlines and tabs into spaces", () => {
    expect(sanitizeSingleLine("a\x1b[32mb\r\nc\td\ne")).toBe("ab c d e");
  });

  test("visibleWidth ignores ANSI SGR and measures CJK and emoji accurately", () => {
    expect(visibleWidth("\x1b[38;2;56;189;248mhello\x1b[0m")).toBe(5);
    expect(visibleWidth("日本語")).toBe(6);
    expect(visibleWidth("a✓b")).toBe(3);
  });

  test("truncateAnsi clips styled text and closes active SGR cleanly", () => {
    const out = truncateAnsi("\x1b[38;2;56;189;248mabcdef\x1b[0m", 4);
    expect(visibleWidth(out)).toBe(4);
    expect(stripTerminalEscapes(out)).toBe("abc…");
    expect(out.endsWith("\x1b[0m")).toBe(true);
  });

  test("wrapAnsiLine preserves SGR across wrapped rows", () => {
    const rows = wrapAnsiLine("\x1b[38;2;56;189;248malpha beta gamma\x1b[0m", 10);
    expect(rows.length).toBe(2);
    expect(rows[0]!.endsWith("\x1b[0m")).toBe(true);
    expect(rows[1]!.startsWith("\x1b[38;2;56;189;248m")).toBe(true);
  });
});

describe("renderMarkdownLines", () => {
  test("strips untrusted terminal escape sequences from Markdown input", () => {
    const lines = renderMarkdownLines("hi \x1b]52;c;evil\x07\x1b[31mthere\x1b[0m", 40, plainTheme);
    expect(lines).toEqual(["hi there"]);
  });

  test("renders headings, bold, italic, and inline code", () => {
    const md = "# Title\n\nSome **bold**, *italic*, _under_, and `code` with snake_case_name.";
    const plain = renderMarkdownLines(md, 80, plainTheme);
    expect(plain[0]).toBe("Title");
    expect(plain[2]).toBe("Some bold, italic, under, and code with snake_case_name.");

    const styled = renderMarkdownLines(md, 80, trueTheme);
    expect(styled[0]).toBe("\x1b[1mTitle\x1b[0m");
    expect(styled[0]).not.toContain("38;2;");
    expect(styled[2]).toContain("\x1b[3m");
    expect(styled[2]).toContain("\x1b[38;2;56;189;248m");
    expect(styled[2]).toContain("snake_case_name");
  });

  test("renders blockquotes with │ prefix", () => {
    const lines = renderMarkdownLines("> Quoted **note** that wraps cleanly here", 24, plainTheme);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(line.startsWith("│ ")).toBe(true);
      expect(visibleWidth(line)).toBeLessThanOrEqual(24);
    }
  });

  test("renders bullet and ordered lists with hanging indentation", () => {
    const md = "- first item text\n1. ordered item text";
    const lines = renderMarkdownLines(md, 14, plainTheme);
    expect(lines[0]!.startsWith("• ")).toBe(true);
    expect(lines[1]!.startsWith("  ")).toBe(true);
    const ordIdx = lines.findIndex((l) => l.startsWith("1. "));
    expect(ordIdx).toBeGreaterThan(0);
    expect(lines[ordIdx + 1]!.startsWith("   ")).toBe(true);
  });

  test("renders framed fenced code blocks with ╭─ lang / │ / ╰─ borders", () => {
    const md = "```ts\nconst x = 1;\nconst y = 2;\n```";
    const lines = renderMarkdownLines(md, 40, plainTheme);
    expect(lines[0]!.startsWith("╭─ ts")).toBe(true);
    expect(lines[1]).toBe("│ const x = 1;");
    expect(lines[2]).toBe("│ const y = 2;");
    expect(lines[3]!.startsWith("╰─")).toBe(true);

    const styled = renderMarkdownLines(md, 40, trueTheme);
    expect(styled[1]).toBe("\x1b[2m│\x1b[0m const x = 1;");
    expect(styled[1]).not.toContain("38;2;");
  });

  test("renders wide Markdown pipe tables with Unicode box borders and exact CJK/emoji alignment", () => {
    const md = [
      "| Name | Status | Note |",
      "| :--- | :---: | ---: |",
      "| 日本語 | ✓ | 42 |",
      "| alpha | OK | 100 |",
    ].join("\n");
    const lines = renderMarkdownLines(md, 60, plainTheme);
    expect(lines[0]!.startsWith("┌")).toBe(true);
    expect(lines[0]).toContain("┬");
    expect(lines[0]!.endsWith("┐")).toBe(true);
    expect(lines[2]!.startsWith("├")).toBe(true);
    expect(lines[2]).toContain("┼");
    expect(lines[2]!.endsWith("┤")).toBe(true);
    expect(lines[lines.length - 1]!.startsWith("└")).toBe(true);
    expect(lines[lines.length - 1]).toContain("┴");
    expect(lines[lines.length - 1]!.endsWith("┘")).toBe(true);

    // Every visual line must share identical display width despite CJK wide chars.
    const widths = lines.map((l) => visibleWidth(l));
    expect(new Set(widths).size).toBe(1);
    expect(widths[0]!).toBeLessThanOrEqual(60);

    // Verify right alignment on numeric column.
    const rowAlpha = lines.find((l) => l.includes("alpha"))!;
    expect(rowAlpha).toContain(" 100 │");
  });

  test("auto-fits wide tables to terminal width by wrapping long cells", () => {
    const md = [
      "| ID | Description |",
      "| --- | --- |",
      "| 1 | This is a long description that must wrap cleanly inside the table cell |",
    ].join("\n");
    const lines = renderMarkdownLines(md, 32, plainTheme);
    expect(lines[0]!.startsWith("┌")).toBe(true);
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(32);
    }
    expect(new Set(lines.map((l) => visibleWidth(l))).size).toBe(1);
  });

  test("falls back to wrapped key-value lines when table is too narrow for box drawing", () => {
    const md = [
      "| Service | Region | Latency |",
      "| --- | --- | --- |",
      "| api | us-east-1 | 18ms |",
      "| web | eu-west-1 | 24ms |",
    ].join("\n");
    const lines = renderMarkdownLines(md, 20, plainTheme);
    expect(lines.some((l) => l.includes("┌"))).toBe(false);
    expect(lines.some((l) => l.includes("Service:"))).toBe(true);
    expect(lines.some((l) => l.includes("api"))).toBe(true);
    expect(lines.some((l) => l.includes("eu-west-1"))).toBe(true);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(20);
    }
  });

  test("strips untrusted ANSI escapes inside table cells and code fence languages", () => {
    const md = [
      "| Col | Val |",
      "| --- | --- |",
      "| \x1b[31mevil\x1b[0m | \x1b]0;spoof\x07safe |",
      "",
      "```ts\x1b[31m",
      "const a = 1;\x1b[2J",
      "```",
    ].join("\n");
    const lines = renderMarkdownLines(md, 50, plainTheme);
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).toContain("evil");
    expect(joined).toContain("safe");
    expect(joined).toContain("const a = 1;");
  });

  test("handles empty table header cells without leaking unclosed SGR escapes", () => {
    const md = ["| | Value |", "| --- | --- |", "| a | 1 |"].join("\n");
    const lines = renderMarkdownLines(md, 40, trueTheme);
    const headerRow = lines[1]!;
    expect(headerRow).not.toContain("\x1b[1m\x1b[38;2;56;189;248m ");
    expect(visibleWidth(headerRow)).toBe(visibleWidth(lines[0]!));
  });

  test("normalizes internal tabs in pipe table cells so borders stay aligned", () => {
    const md = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| foo\tbar | baz\t\tqux |",
    ].join("\n");
    const lines = renderMarkdownLines(md, 60, plainTheme);
    expect(lines.join("\n")).not.toContain("\t");
    expect(new Set(lines.map((l) => visibleWidth(l))).size).toBe(1);
    expect(lines.some((l) => l.includes("foo bar"))).toBe(true);
    expect(lines.some((l) => l.includes("baz qux"))).toBe(true);
  });
});

describe("markdown links (OSC 8) and bold inline code", () => {
  test("renders file:// links with clean line numbers and OSC 8 hyperlinks in color mode", () => {
    const md =
      "Updated [config.json](file:///Users/your-user/.herald/config.json#L12-L19) and [config.json](file:///Users/your-user/.herald/config.json#L14) and [config.ts:80](file:///Users/your-user/src/app/src/config.ts#L80).";

    const plain = renderMarkdownLines(md, 120, plainTheme).join("\n");
    expect(plain).toBe("Updated config.json:12-19 and config.json:14 and config.ts:80.");
    expect(plain).not.toContain("file://");
    expect(plain).not.toContain("\x1b]");

    const styled = renderMarkdownLines(md, 120, trueTheme).join("\n");
    expect(styled).toContain("\x1b]8;;file:///Users/your-user/.herald/config.json#L12-L19\x1b\\");
    expect(styled).toContain("config.json:12-19");
    expect(styled).toContain("\x1b]8;;file:///Users/your-user/.herald/config.json#L14\x1b\\");
    expect(styled).toContain("config.json:14");
    expect(styled).toContain("config.ts:80");
    expect(styled).not.toContain("config.ts:80:80");
    expect(styled).toContain("\x1b]8;;\x1b\\");
    expect(stripTerminalEscapes(styled)).toBe(plain);
  });

  test("renders http(s) links with OSC 8 in color mode and label (url) in NO_COLOR", () => {
    const md = "See [docs](https://example.com/docs) and [https://example.com](https://example.com).";
    const plain = renderMarkdownLines(md, 120, plainTheme).join("\n");
    expect(plain).toBe("See docs (https://example.com/docs) and https://example.com.");

    const styled = renderMarkdownLines(md, 120, trueTheme).join("\n");
    expect(styled).toContain("\x1b]8;;https://example.com/docs\x1b\\");
    expect(styled).toContain("\x1b]8;;https://example.com\x1b\\");
    expect(stripTerminalEscapes(styled)).toBe("See docs and https://example.com.");
  });

  test("strips unsafe URL schemes from markdown links", () => {
    const md = "Avoid [click](javascript:alert(1)) links.";
    const plain = renderMarkdownLines(md, 80, plainTheme).join("\n");
    const styled = renderMarkdownLines(md, 80, trueTheme).join("\n");
    expect(plain).toBe("Avoid click links.");
    expect(styled).not.toContain("\x1b]8;;");
    expect(styled).not.toContain("javascript:");
  });

  test("wrapAnsiLine and truncateAnsi close and reopen OSC 8 hyperlinks cleanly", () => {
    const link = "\x1b]8;;https://example.com/long\x1b\\\x1b[4malpha beta gamma\x1b[0m\x1b]8;;\x1b\\";
    const wrapped = wrapAnsiLine(link, 10);
    expect(wrapped.length).toBe(2);
    expect(wrapped[0]!).toContain("\x1b]8;;\x1b\\");
    expect(wrapped[1]!).toContain("\x1b]8;;https://example.com/long\x1b\\");
    expect(wrapped[1]!).toContain("\x1b]8;;\x1b\\");
    // Balanced open/close count on each row.
    for (const row of wrapped) {
      const opens = (row.match(/\x1b\]8;;https:\/\/example\.com\/long\x1b\\/g) ?? []).length;
      const closes = (row.match(/\x1b\]8;;\x1b\\/g) ?? []).length;
      expect(opens).toBe(closes);
    }

    const truncated = truncateAnsi(link, 8);
    expect(visibleWidth(truncated)).toBe(8);
    expect(truncated).toContain("\x1b]8;;\x1b\\");
    expect(truncated.endsWith("\x1b[0m")).toBe(true);
    expect(stripTerminalEscapes(truncated)).toBe("alpha b…");
  });

  test("renders inline code inside bold text without literal backticks", () => {
    const md = "Set **`gemini-4-helium-medium`** as default (and **`foo` bar**).";
    const plain = renderMarkdownLines(md, 80, plainTheme).join("\n");
    expect(plain).toBe("Set gemini-4-helium-medium as default (and foo bar).");
    expect(plain).not.toContain("`");

    const styled = renderMarkdownLines(md, 80, trueTheme).join("\n");
    expect(styled).not.toContain("`");
    expect(styled).toContain("\x1b[1m\x1b[38;2;56;189;248mgemini-4-helium-medium\x1b[0m");
    expect(styled).toContain("\x1b[1m bar\x1b[0m");
  });
});
