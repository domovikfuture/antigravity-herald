import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { runCli, type CliIO } from "../src/cli";
import { checkForUpdate, compareSemver } from "../src/update-check";

function makeCliIO(fetchFn: typeof fetch): CliIO & { out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  return {
    stdin: {} as unknown as NodeJS.ReadableStream,
    stdout: { write: (chunk: string) => { stdout += chunk; } } as unknown as NodeJS.WriteStream,
    stderr: { write: (chunk: string) => { stderr += chunk; } } as unknown as NodeJS.WriteStream,
    env: {},
    fetch: fetchFn,
    cwd: "/tmp",
    out: () => stdout,
    err: () => stderr,
  };
}

describe("compareSemver", () => {
  test("compares numeric major.minor.patch versions cleanly", () => {
    expect(compareSemver("0.6.0", "0.6.1")).toBe(-1);
    expect(compareSemver("v0.6.10", "0.6.2")).toBe(1);
    expect(compareSemver("0.6.1", "0.6.1-rc.1")).toBe(0);
    expect(compareSemver("invalid", "0.6.1")).toBe(0);
  });
});

describe("checkForUpdate", () => {
  test("caches result in hub_state for 24h and bypasses cache on force: true", async () => {
    const db = openDatabase(":memory:");
    let calls = 0;
    let now = 1_000_000;
    let latest = "0.7.0";
    const fakeFetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ version: latest }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const r1 = await checkForUpdate({ currentVersion: "0.6.1", db, fetch: fakeFetch, nowSec: () => now });
      expect(r1).toEqual({ current: "0.6.1", latest: "0.7.0", updateAvailable: true, checkedAt: now });
      expect(calls).toBe(1);

      // Inside TTL: cached
      now += 3600;
      latest = "0.8.0";
      const r2 = await checkForUpdate({ currentVersion: "0.6.1", db, fetch: fakeFetch, nowSec: () => now });
      expect(r2?.latest).toBe("0.7.0");
      expect(calls).toBe(1);

      // Force bypasses cache
      const r3 = await checkForUpdate({ currentVersion: "0.6.1", db, fetch: fakeFetch, nowSec: () => now, force: true });
      expect(r3?.latest).toBe("0.8.0");
      expect(calls).toBe(2);

      // After TTL: refreshes automatically
      now += 86_401;
      latest = "0.6.1";
      const r4 = await checkForUpdate({ currentVersion: "0.6.1", db, fetch: fakeFetch, nowSec: () => now });
      expect(r4?.updateAvailable).toBe(false);
      expect(calls).toBe(3);

      // Upgrading currentVersion invalidates the stale cached entry immediately
      latest = "0.9.8";
      const r5 = await checkForUpdate({ currentVersion: "0.9.7", db, fetch: fakeFetch, nowSec: () => now });
      expect(r5).toEqual({ current: "0.9.7", latest: "0.9.8", updateAvailable: true, checkedAt: now });
      expect(calls).toBe(4);
    } finally {
      db.close();
    }
  });

  test("degrades cleanly to null when offline or response is malformed", async () => {
    const offline = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await checkForUpdate({ currentVersion: "0.6.1", fetch: offline })).toBeNull();

    const badJson = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    expect(await checkForUpdate({ currentVersion: "0.6.1", fetch: badJson })).toBeNull();
  });

  test("herald update CLI prints upgrade instructions when newer version exists", async () => {
    const io = makeCliIO((async () =>
      new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 })) as unknown as typeof fetch);
    const code = await runCli(["update"], io);
    expect(code).toBe(0);
    expect(io.out()).toContain("Update available:");
    expect(io.out()).toContain("v9.9.9");
    expect(io.out()).toContain("herald upgrade");
    expect(io.out()).toContain("brew upgrade domovikfuture/tap/herald");
  });
});
