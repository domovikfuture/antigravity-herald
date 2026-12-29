import { describe, expect, test } from "bun:test";
import { DesktopNotifier, sendDesktopNotification } from "../src/channels/desktop-notify";

describe("sendDesktopNotification (v0.6.1)", () => {
  test("is a no-op returning false on non-darwin platforms", async () => {
    let called = false;
    const ok = await sendDesktopNotification("Title", "Body", {
      platform: "linux",
      spawn: (() => {
        called = true;
        throw new Error("should not run");
      }) as unknown as typeof Bun.spawn,
    });
    expect(ok).toBe(false);
    expect(called).toBe(false);
  });

  test("passes title and body safely via osascript argv without interpolation", async () => {
    let capturedArgs: string[] = [];
    const ok = await sendDesktopNotification('Herald "Test" $(id)', 'Line 1\nLine 2 "quote"', {
      platform: "darwin",
      subtitle: "sub",
      sound: true,
      spawn: ((args: string[]) => {
        capturedArgs = args;
        return { exited: Promise.resolve(0), kill: () => {} };
      }) as unknown as typeof Bun.spawn,
    });
    expect(ok).toBe(true);
    expect(capturedArgs[0]).toBe("osascript");
    const sep = capturedArgs.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    // The AppleScript source itself must not contain user-provided strings.
    const scriptSource = capturedArgs.slice(1, sep).join(" ");
    expect(scriptSource).not.toContain("$(id)");
    expect(scriptSource).not.toContain("Line 1");
    expect(capturedArgs.slice(sep + 1)).toEqual(['Line 1 Line 2 "quote"', 'Herald "Test" $(id)', "sub"]);
  });

  test("swallows spawn errors and returns false", async () => {
    const ok = await sendDesktopNotification("Title", "Body", {
      platform: "darwin",
      spawn: (() => {
        throw new Error("osascript missing");
      }) as unknown as typeof Bun.spawn,
    });
    expect(ok).toBe(false);
  });
});

describe("DesktopNotifier dedup", () => {
  test("respects isEnabled and deduplicates repeated keys inside dedupMs", async () => {
    let enabled = true;
    let now = 1000;
    const sent: string[] = [];
    const notifier = new DesktopNotifier({
      isEnabled: () => enabled,
      dedupMs: 10_000,
      nowMs: () => now,
      send: async (title, body) => {
        sent.push(`${title}:${body}`);
        return true;
      },
    });

    expect(await notifier.notify("k1", "T", "B1")).toBe(true);
    now = 5000;
    expect(await notifier.notify("k1", "T", "B2")).toBe(false); // deduped
    expect(await notifier.notify("k2", "T", "B3")).toBe(true);
    now = 12_000;
    expect(await notifier.notify("k1", "T", "B4")).toBe(true); // window elapsed
    enabled = false;
    expect(await notifier.notify("k3", "T", "B5")).toBe(false);
    expect(sent).toEqual(["T:B1", "T:B3", "T:B4"]);
  });
});
