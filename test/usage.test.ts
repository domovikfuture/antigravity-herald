// Unit tests for src/acp/usage.ts parsing/formatting and src/channels/tui-banner.ts
// `renderUsageCard` Quota Card output.

import { describe, expect, test } from "bun:test";
import {
  fetchParsedUsage,
  formatUsageReset,
  parseAgyUsageOutput,
  type ParsedUsageSnapshot,
} from "../src/acp/usage";
import { renderUsageCard } from "../src/channels/tui-banner";
import { visibleWidth } from "../src/channels/tui-markdown";
import { createTheme } from "../src/channels/tui-theme";

const SAMPLE_AGY_OUTPUT = [
  "Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-30T13:55:21Z",
  "Gemini Models\tFive Hour Limit Remaining\t63%\t2026-12-28T22:53:13Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
].join("\n");

describe("parseAgyUsageOutput", () => {
  test("parses tab-separated agy usage rows with optional ISO reset timestamps", () => {
    const snap = parseAgyUsageOutput(SAMPLE_AGY_OUTPUT, 1_700_000_000_000);
    expect(snap.ok).toBe(true);
    expect(snap.fetchedAt).toBe(1_700_000_000_000);
    expect(snap.entries).toEqual([
      {
        group: "Gemini Models",
        window: "Weekly Limit Remaining",
        windowKind: "weekly",
        remainingPercent: 55,
        resetAt: "2026-12-30T13:55:21Z",
      },
      {
        group: "Gemini Models",
        window: "Five Hour Limit Remaining",
        windowKind: "five_hour",
        remainingPercent: 63,
        resetAt: "2026-12-28T22:53:13Z",
      },
      {
        group: "Claude and GPT models",
        window: "Weekly Limit Remaining",
        windowKind: "weekly",
        remainingPercent: 100,
        resetAt: null,
      },
      {
        group: "Claude and GPT models",
        window: "Five Hour Limit Remaining",
        windowKind: "five_hour",
        remainingPercent: 100,
        resetAt: null,
      },
    ]);
  });

  test("parses multi-space separated rows and clamps percentages to 0..100", () => {
    const raw = "Gemini Models    Five Hour Limit Remaining    120%    2026-12-28T22:53:13Z";
    const snap = parseAgyUsageOutput(raw);
    expect(snap.ok).toBe(true);
    expect(snap.entries.length).toBe(1);
    expect(snap.entries[0]!.remainingPercent).toBe(100);
    expect(snap.entries[0]!.windowKind).toBe("five_hour");
  });

  test("parses TTY space-separated reset timestamps and strips spinner CR prefixes", () => {
    const ttyRaw = [
      "\r⠋ Fetching usage...\r⠙ Fetching usage...\rQuota:",
      "Gemini Models          Weekly Limit Remaining     97%   2026-12-30 16:55 +03",
      "Gemini Models          Five Hour Limit Remaining  99%   2026-12-29 06:53 +03",
      "Claude and GPT models  Weekly Limit Remaining     100%  ",
    ].join("\n");
    const snap = parseAgyUsageOutput(ttyRaw);
    expect(snap.ok).toBe(true);
    expect(snap.raw.startsWith("Quota:")).toBe(true);
    expect(snap.entries).toEqual([
      {
        group: "Gemini Models",
        window: "Weekly Limit Remaining",
        windowKind: "weekly",
        remainingPercent: 97,
        resetAt: "2026-12-30T16:55:00+03:00",
      },
      {
        group: "Gemini Models",
        window: "Five Hour Limit Remaining",
        windowKind: "five_hour",
        remainingPercent: 99,
        resetAt: "2026-12-29T06:53:00+03:00",
      },
      {
        group: "Claude and GPT models",
        window: "Weekly Limit Remaining",
        windowKind: "weekly",
        remainingPercent: 100,
        resetAt: null,
      },
    ]);
  });

  test("returns ok=false on empty output and preserves raw text when unstructured", () => {
    expect(parseAgyUsageOutput("   \n  ").ok).toBe(false);
    const custom = parseAgyUsageOutput("Custom quota summary line");
    expect(custom.ok).toBe(true);
    expect(custom.entries).toEqual([]);
    expect(custom.raw).toBe("Custom quota summary line");
  });
});

describe("formatUsageReset", () => {
  test("formats sub-hour, multi-hour, multi-day, and past timestamps", () => {
    const now = Date.parse("2026-12-28T21:50:00Z");
    expect(formatUsageReset(null, now)).toBe("");
    expect(formatUsageReset("2026-12-28T22:25:00Z", now)).toMatch(/^in 35m · \d{2}:\d{2}$/);
    expect(formatUsageReset("2026-12-29T00:05:00Z", now)).toMatch(/^in 2h 15m · \d{2}:\d{2}$/);
    expect(formatUsageReset("2026-12-30T13:55:00Z", now)).toMatch(/^in 1d 16h · [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/);
    expect(formatUsageReset("2026-12-28T21:00:00Z", now)).toMatch(/^resetting now \(\d{2}:\d{2}\)$/);
  });
});

describe("fetchParsedUsage", () => {
  test("redacts secrets on success, non-zero exit, and thrown error", async () => {
    const redact = (s: string) => s.replace(/SECRET123/g, "[REDACTED]");

    const ok = await fetchParsedUsage({
      runUsage: async () => ({
        code: 0,
        stdout: `${SAMPLE_AGY_OUTPUT}\nDebug token=SECRET123`,
        stderr: "",
      }),
      redact,
      nowMs: 1234,
    });
    expect(ok.ok).toBe(true);
    expect(ok.entries.length).toBe(4);
    expect(ok.raw).not.toContain("SECRET123");

    const fail = await fetchParsedUsage({
      runUsage: async () => ({ code: 2, stdout: "", stderr: "boom SECRET123" }),
      redact,
    });
    expect(fail.ok).toBe(false);
    expect(fail.error).toContain("[REDACTED]");
    expect(fail.error).not.toContain("SECRET123");

    const thrown = await fetchParsedUsage({
      runUsage: async () => {
        throw new Error("spawn ENOENT SECRET123");
      },
      redact,
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.error).toContain("[REDACTED]");
  });
});

describe("renderUsageCard", () => {
  test("renders bordered Quota Card with 5-hour sorted before Weekly and respects terminal width", () => {
    const snap = parseAgyUsageOutput(SAMPLE_AGY_OUTPUT);
    const now = Date.parse("2026-12-28T21:50:00Z");
    const theme = createTheme("none");

    const lines = renderUsageCard(snap, 84, theme, now);
    expect(lines[0]).toContain("Antigravity Quota");
    const joined = lines.join("\n");
    expect(joined).toContain("Gemini Models");
    expect(joined).toContain("Claude and GPT models");
    expect(joined).toContain("5-hour");
    expect(joined).toContain("Weekly");
    expect(joined).toContain("63%");
    expect(joined).toContain("55%");
    expect(joined).toContain("100%");
    expect(joined.indexOf("5-hour")).toBeLessThan(joined.indexOf("Weekly"));
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(84);
    }

    const narrow = renderUsageCard(snap, 44, theme, now);
    for (const line of narrow) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(44);
    }
  });

  test("renders error snapshot cleanly without throwing", () => {
    const errSnap: ParsedUsageSnapshot = {
      ok: false,
      fetchedAt: Date.now(),
      entries: [],
      raw: "agy usage failed: exit code 1",
      error: "agy usage failed: exit code 1",
    };
    const lines = renderUsageCard(errSnap, 70, createTheme("none"));
    expect(lines.join("\n")).toContain("agy usage failed: exit code 1");
  });
});
