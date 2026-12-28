import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helpText, runCli, VALUE_FLAGS, type CliIO } from "../src/cli";
import { appConfigSchema } from "../src/config";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeIO extends CliIO {
  out(): string;
  err(): string;
}

function makeIO(overrides: Partial<CliIO> = {}): FakeIO {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const stream = (chunks: string[]): NodeJS.WriteStream =>
    ({
      write: (chunk: string | Uint8Array): boolean => {
        chunks.push(String(chunk));
        return true;
      },
      columns: 200,
    }) as unknown as NodeJS.WriteStream;

  const io: FakeIO = {
    stdin: process.stdin,
    stdout: stream(outChunks),
    stderr: stream(errChunks),
    env: { HOME: makeTempDir("herald-mcp-oshome-") },
    isTTY: false,
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
  };
  Object.assign(io, overrides);
  return io;
}

function writeConfig(home: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    `${JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }, null, 2)}\n`,
  );
}

function writeEnv(home: string, lines: string[]): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".env"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

function readRawConfig(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
}

const RESTART_NOTE = "note: daemon not running — the change applies on its next start";
const DEMO_SECRET_VALUE = "demo_secret_value_not_real_987654";
const DEMO_DAEMON_VALUE = "demo_daemon_token_not_real_654321";
const DEMO_BOT_VALUE = "demo_telegram_value_not_real_123456";

describe("herald mcp help & VALUE_FLAGS", () => {
  test("VALUE_FLAGS includes all mcp value flags", () => {
    for (const flag of ["transport", "command", "arg", "env", "url", "header", "role"]) {
      expect(VALUE_FLAGS.has(flag)).toBe(true);
    }
  });

  test("helpText documents mcp subcommands", () => {
    const text = helpText();
    expect(text).toContain("mcp list [--project <slug>] [--json]");
    expect(text).toContain("mcp add <name> --transport stdio");
    expect(text).toContain("mcp add <name> --transport http|sse");
    expect(text).toContain("mcp remove <name> [--project <slug>]");
    expect(text).toContain("mcp enable|disable <name> [--project <slug>]");
  });

  test("unknown mcp subcommand exits 1", async () => {
    const home = makeTempDir("herald-mcp-unknown-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "mcp", "bogus"], io)).toBe(1);
    expect(io.err()).toContain("unknown mcp subcommand");
  });
});

describe("herald mcp list", () => {
  test("reports empty state when no MCP servers are configured", async () => {
    const home = makeTempDir("herald-mcp-list-empty-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "mcp", "list"], io)).toBe(0);
    expect(io.out()).toContain("No MCP servers configured.");

    const jsonIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "list", "--json"], jsonIO)).toBe(0);
    expect(JSON.parse(jsonIO.out())).toEqual({ project: null, servers: [] });
  });

  test("lists profile servers with placeholder statuses and never prints resolved secrets", async () => {
    const home = makeTempDir("herald-mcp-list-");
    writeConfig(home, {
      mcpServers: [
        {
          name: "alpha",
          type: "stdio",
          command: "/usr/bin/env",
          args: ["--demo=${MCP_DEMO_KEY}"],
          env: {
            DEMO_KEY: "${MCP_DEMO_KEY}",
            MISSING_KEY: "${MCP_MISSING_KEY}",
            BLOCKED_KEY: "${TELEGRAM_BOT_TOKEN}",
          },
          roles: ["hub", "worker"],
          enabled: true,
        },
        {
          name: "beta",
          type: "http",
          url: "http://127.0.0.1:0/mcp",
          headers: {
            Authorization: "Bearer ${MCP_DEMO_KEY}",
            "X-Daemon": "${DAEMON_TOKEN}",
            "X-Literal": "literal_header_never_printed",
          },
          roles: ["worker", "judge"],
          enabled: false,
        },
      ],
    });
    writeEnv(home, [
      `MCP_DEMO_KEY=${DEMO_SECRET_VALUE}`,
      `TELEGRAM_BOT_TOKEN=${DEMO_BOT_VALUE}`,
    ]);
    writeFileSync(join(home, "daemon.token"), DEMO_DAEMON_VALUE, { mode: 0o600 });

    const textIO = makeIO({ env: { ...makeIO().env, HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "mcp", "list"], textIO)).toBe(0);
    const text = textIO.out();
    expect(text).toContain("alpha");
    expect(text).toContain("stdio");
    expect(text).toContain("enabled");
    expect(text).toContain("MCP_DEMO_KEY=set");
    expect(text).toContain("MCP_MISSING_KEY=missing");
    expect(text).toContain("TELEGRAM_BOT_TOKEN=blocked");
    expect(text).toContain("beta");
    expect(text).toContain("http");
    expect(text).toContain("disabled");
    expect(text).toContain("DAEMON_TOKEN=blocked");
    for (const secret of [DEMO_SECRET_VALUE, DEMO_DAEMON_VALUE, DEMO_BOT_VALUE, "literal_header_never_printed"]) {
      expect(text).not.toContain(secret);
      expect(textIO.err()).not.toContain(secret);
    }

    const jsonIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "list", "--json"], jsonIO)).toBe(0);
    const rawJson = jsonIO.out();
    for (const secret of [DEMO_SECRET_VALUE, DEMO_DAEMON_VALUE, DEMO_BOT_VALUE, "literal_header_never_printed"]) {
      expect(rawJson).not.toContain(secret);
      expect(jsonIO.err()).not.toContain(secret);
    }
    const payload = JSON.parse(rawJson) as {
      project: string | null;
      servers: Array<Record<string, unknown>>;
    };
    expect(payload.project).toBeNull();
    expect(payload.servers).toHaveLength(2);
    expect(payload.servers[0]).toEqual({
      name: "alpha",
      type: "stdio",
      enabled: true,
      roles: ["hub", "worker"],
      source: "profile",
      command: "/usr/bin/env",
      args: ["--demo=${MCP_DEMO_KEY}"],
      envKeys: ["DEMO_KEY", "MISSING_KEY", "BLOCKED_KEY"],
      vars: [
        { name: "MCP_DEMO_KEY", status: "set" },
        { name: "MCP_MISSING_KEY", status: "missing" },
        { name: "TELEGRAM_BOT_TOKEN", status: "blocked" },
      ],
    });
    expect(payload.servers[1]).toEqual({
      name: "beta",
      type: "http",
      enabled: false,
      roles: ["worker", "judge"],
      source: "profile",
      url: "http://127.0.0.1:0/mcp",
      headerNames: ["Authorization", "X-Daemon", "X-Literal"],
      vars: [
        { name: "MCP_DEMO_KEY", status: "set" },
        { name: "DAEMON_TOKEN", status: "blocked" },
      ],
    });
  });

  test("redacts a resolved secret even if it appears literally inside url or args", async () => {
    const home = makeTempDir("herald-mcp-list-redact-");
    writeConfig(home, {
      mcpServers: [
        {
          name: "leaky-arg",
          type: "stdio",
          command: "/usr/bin/env",
          args: [`--token=${DEMO_SECRET_VALUE}`],
        },
        {
          name: "leaky-url",
          type: "http",
          url: `http://127.0.0.1:0/mcp?token=${DEMO_SECRET_VALUE}`,
        },
      ],
    });
    writeEnv(home, [`MCP_DEMO_KEY=${DEMO_SECRET_VALUE}`]);

    const io = makeIO();
    expect(await runCli(["--home", home, "mcp", "list", "--json"], io)).toBe(0);
    expect(io.out()).not.toContain(DEMO_SECRET_VALUE);
    expect(io.out()).toContain("[REDACTED]");
  });

  test("merges profile and project overrides with --project", async () => {
    const home = makeTempDir("herald-mcp-list-project-");
    writeConfig(home, {
      mcpServers: [
        { name: "shared", type: "stdio", command: "/usr/bin/env", roles: ["hub", "worker"] },
        { name: "only-profile", type: "http", url: "http://127.0.0.1:0/mcp", roles: ["hub"] },
      ],
      projects: [
        {
          slug: "demo",
          paths: [home],
          mcpServers: [
            { name: "shared", type: "stdio", command: "/usr/bin/env", enabled: false, roles: ["worker"] },
            { name: "only-project", type: "http", url: "http://127.0.0.1:0/mcp", roles: ["worker", "judge"] },
          ],
        },
      ],
    });

    const io = makeIO();
    expect(await runCli(["--home", home, "mcp", "list", "--project", "demo", "--json"], io)).toBe(0);
    const payload = JSON.parse(io.out()) as {
      project: string;
      servers: Array<{ name: string; enabled: boolean; source: string; roles: string[] }>;
    };
    expect(payload.project).toBe("demo");
    expect(payload.servers.map((s) => ({ name: s.name, enabled: s.enabled, source: s.source, roles: s.roles }))).toEqual([
      { name: "shared", enabled: false, source: "project", roles: ["worker"] },
      { name: "only-profile", enabled: true, source: "profile", roles: ["hub"] },
      { name: "only-project", enabled: true, source: "project", roles: ["worker", "judge"] },
    ]);

    const badIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "list", "--project", "missing"], badIO)).toBe(1);
    expect(badIO.err()).toContain('unknown project "missing"');
  });
});

describe("herald mcp add", () => {
  test("adds a stdio server, preserves unknown keys, splits env on first '=', and prints restart note", async () => {
    const home = makeTempDir("herald-mcp-add-stdio-");
    writeConfig(home, {
      unknownTop: { keep: true },
      mcpServers: [{ name: "existing", type: "http", url: "http://127.0.0.1:0/mcp", customServer: 42 }],
    });
    writeEnv(home, [`MCP_DEMO_KEY=${DEMO_SECRET_VALUE}`]);

    const io = makeIO();
    const code = await runCli(
      [
        "--home",
        home,
        "mcp",
        "add",
        "demo-stdio",
        "--transport",
        "stdio",
        "--command",
        "/usr/bin/env",
        "--arg=--version",
        "--arg",
        "a,b",
        "--env",
        "API_KEY=${MCP_DEMO_KEY}",
        "--env",
        "KV_PAIR=foo=bar==baz",
        "--role",
        "hub",
        "--role",
        "worker,judge",
        "--disabled",
      ],
      io,
    );
    expect(code).toBe(0);
    expect(io.err()).toContain(RESTART_NOTE);
    expect(io.err()).not.toContain("warning:");
    expect(io.out()).not.toContain(DEMO_SECRET_VALUE);
    expect(io.err()).not.toContain(DEMO_SECRET_VALUE);

    const raw = readRawConfig(home);
    expect(raw.unknownTop).toEqual({ keep: true });
    const servers = raw.mcpServers as Array<Record<string, unknown>>;
    expect(servers[0]).toEqual({
      name: "existing",
      type: "http",
      url: "http://127.0.0.1:0/mcp",
      customServer: 42,
    });
    expect(servers[1]).toEqual({
      name: "demo-stdio",
      type: "stdio",
      command: "/usr/bin/env",
      args: ["--version", "a,b"],
      env: {
        API_KEY: "${MCP_DEMO_KEY}",
        KV_PAIR: "foo=bar==baz",
      },
      roles: ["hub", "worker", "judge"],
      enabled: false,
    });
    expect(() => appConfigSchema.parse(raw)).not.toThrow();
  });

  test("adds an http server and parses --header with ':' or '=' splitting on first separator", async () => {
    const home = makeTempDir("herald-mcp-add-http-");
    writeConfig(home);

    const io = makeIO();
    const code = await runCli(
      [
        "--home",
        home,
        "mcp",
        "add",
        "demo-http",
        "--transport",
        "http",
        "--url",
        "http://127.0.0.1:0/mcp",
        "--header",
        "Authorization: Bearer ${MCP_DEMO_KEY}",
        "--header",
        "X-Eq: a=b",
        "--header",
        "X-Colon=foo:bar",
      ],
      io,
    );
    expect(code).toBe(0);
    expect(io.err()).toContain(RESTART_NOTE);
    expect(io.err()).not.toContain("warning:");

    const raw = readRawConfig(home);
    const servers = raw.mcpServers as Array<Record<string, unknown>>;
    expect(servers).toEqual([
      {
        name: "demo-http",
        type: "http",
        url: "http://127.0.0.1:0/mcp",
        headers: {
          Authorization: "Bearer ${MCP_DEMO_KEY}",
          "X-Eq": "a=b",
          "X-Colon": "foo:bar",
        },
        roles: ["hub", "worker"],
        enabled: true,
      },
    ]);
  });

  test("warns on --transport sse and on bare stdio --command", async () => {
    const home = makeTempDir("herald-mcp-add-warn-");
    writeConfig(home);

    const sseIO = makeIO();
    expect(
      await runCli(
        ["--home", home, "mcp", "add", "legacy-sse", "--transport", "sse", "--url", "http://127.0.0.1:0/mcp"],
        sseIO,
      ),
    ).toBe(0);
    expect(sseIO.err().toLowerCase()).toContain("warning:");
    expect(sseIO.err().toLowerCase()).toContain("sse");
    expect(sseIO.err()).toContain(RESTART_NOTE);

    const bareIO = makeIO();
    expect(
      await runCli(
        ["--home", home, "mcp", "add", "bare-cmd", "--transport", "stdio", "--command", "demo-tool"],
        bareIO,
      ),
    ).toBe(0);
    expect(bareIO.err().toLowerCase()).toContain("warning:");
    expect(bareIO.err().toLowerCase()).toContain("absolute");
    expect(bareIO.err()).toContain(RESTART_NOTE);
  });

  test("warns on literal secret-like env/header values without echoing the secret value", async () => {
    const home = makeTempDir("herald-mcp-add-literal-warn-");
    writeConfig(home);

    const literalEnv = "plain_demo_env_value_not_real";
    const literalHeader = "plain_demo_hdr_value_not_real";
    const stdioIO = makeIO();
    expect(
      await runCli(
        [
          "--home",
          home,
          "mcp",
          "add",
          "lit-stdio",
          "--transport",
          "stdio",
          "--command",
          "/usr/bin/env",
          "--env",
          `API_KEY=${literalEnv}`,
          "--env",
          "LOG_LEVEL=info",
        ],
        stdioIO,
      ),
    ).toBe(0);
    expect(stdioIO.err().toLowerCase()).toContain("warning:");
    expect(stdioIO.err()).toContain("API_KEY");
    expect(stdioIO.err()).not.toContain(literalEnv);
    expect(stdioIO.out()).not.toContain(literalEnv);

    const httpIO = makeIO();
    expect(
      await runCli(
        [
          "--home",
          home,
          "mcp",
          "add",
          "lit-http",
          "--transport",
          "http",
          "--url",
          "http://127.0.0.1:0/mcp",
          "--header",
          `Authorization: Bearer ${literalHeader}`,
        ],
        httpIO,
      ),
    ).toBe(0);
    expect(httpIO.err().toLowerCase()).toContain("warning:");
    expect(httpIO.err()).toContain("Authorization");
    expect(httpIO.err()).not.toContain(literalHeader);
    expect(httpIO.out()).not.toContain(literalHeader);
  });

  test("refuses blocked hub secret placeholders and leaves config.json byte-identical", async () => {
    const home = makeTempDir("herald-mcp-add-blocked-");
    writeConfig(home);
    const before = readFileSync(join(home, "config.json"), "utf8");

    const cases = [
      ["b1", "--transport", "stdio", "--command", "/usr/bin/env", "--env", "X=${TELEGRAM_BOT_TOKEN}"],
      ["b2", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--header", "Authorization: Bearer ${DAEMON_TOKEN}"],
      ["b3", "--transport", "stdio", "--command", "/usr/bin/env", "--arg=--t=${DAEMON_TOKEN}"],
      ["b4", "--transport", "http", "--url", "http://127.0.0.1:0/mcp?t=${TELEGRAM_BOT_TOKEN}"],
    ];
    for (const args of cases) {
      const io = makeIO();
      expect(await runCli(["--home", home, "mcp", "add", ...args], io)).toBe(1);
      expect(io.err().toLowerCase()).toContain("blocked");
      expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
    }
  });

  test("refuses duplicate names in the same scope and leaves config.json untouched", async () => {
    const home = makeTempDir("herald-mcp-add-dup-");
    writeConfig(home, {
      mcpServers: [{ name: "dup", type: "http", url: "http://127.0.0.1:0/mcp" }],
      projects: [{ slug: "web", paths: [home] }],
    });
    const before = readFileSync(join(home, "config.json"), "utf8");

    const profileDup = makeIO();
    expect(
      await runCli(["--home", home, "mcp", "add", "dup", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"], profileDup),
    ).toBe(1);
    expect(profileDup.err()).toContain("already exists");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);

    // Same name in a project override is allowed.
    const projOverride = makeIO();
    expect(
      await runCli(
        ["--home", home, "mcp", "add", "dup", "--project", "web", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--disabled"],
        projOverride,
      ),
    ).toBe(0);
    const afterOverride = readFileSync(join(home, "config.json"), "utf8");

    // Repeating inside the same project refuses.
    const projDup = makeIO();
    expect(
      await runCli(
        ["--home", home, "mcp", "add", "dup", "--project", "web", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"],
        projDup,
      ),
    ).toBe(1);
    expect(projDup.err()).toContain("already exists");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(afterOverride);
  });

  test("leaves config.json byte-identical and writes no temp files on validation or config errors", async () => {
    const home = makeTempDir("herald-mcp-add-invalid-");
    writeConfig(home, { projects: [{ slug: "web", paths: [home] }] });
    const before = readFileSync(join(home, "config.json"), "utf8");

    const invalidCases: Array<{ args: string[]; expectedError: string }> = [
      { args: ["BadName", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"], expectedError: "invalid MCP server config" },
      { args: ["bad-url", "--transport", "http", "--url", "ftp://127.0.0.1/mcp"], expectedError: "invalid MCP server config" },
      { args: ["bad-env", "--transport", "stdio", "--command", "/usr/bin/env", "--env", "NO_EQUALS"], expectedError: "invalid --env" },
      { args: ["bad-hdr", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--header", "NoSeparator"], expectedError: "invalid --header" },
      { args: ["bad-hdr2", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--header", ":a=b"], expectedError: "invalid --header" },
      { args: ["bad-role", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--role", "admin"], expectedError: "invalid --role" },
      { args: ["empty-role", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--role", ""], expectedError: "invalid --role" },
      { args: ["comma-role", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--role", ","], expectedError: "invalid --role" },
      { args: ["bad-mix", "--transport", "stdio", "--command", "/usr/bin/env", "--url", "http://127.0.0.1:0/mcp"], expectedError: "only valid with --transport http|sse" },
    ];
    for (const { args, expectedError } of invalidCases) {
      const io = makeIO();
      expect(await runCli(["--home", home, "mcp", "add", ...args], io)).toBe(1);
      expect(io.err()).toContain(expectedError);
      expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
      expect(readdirSync(home).some((name) => name.endsWith(".tmp"))).toBe(false);
    }

    // Secret-shaped malformed --env / --header values must never be echoed.
    const leakedEnv = "literal_env_secret_no_equals_987";
    const badEnvIO = makeIO();
    expect(
      await runCli(["--home", home, "mcp", "add", "leak-env", "--transport", "stdio", "--command", "/usr/bin/env", "--env", leakedEnv], badEnvIO),
    ).toBe(1);
    expect(badEnvIO.err()).toBe("error: invalid --env value (expected KEY=VALUE)\n");
    expect(badEnvIO.out()).not.toContain(leakedEnv);
    expect(badEnvIO.err()).not.toContain(leakedEnv);

    const leakedHeader = "Bearer literal_header_secret_no_sep_654";
    const badHdrIO = makeIO();
    expect(
      await runCli(["--home", home, "mcp", "add", "leak-hdr", "--transport", "http", "--url", "http://127.0.0.1:0/mcp", "--header", leakedHeader], badHdrIO),
    ).toBe(1);
    expect(badHdrIO.err()).toBe('error: invalid --header value (expected "Name: Value" or "Name=Value")\n');
    expect(badHdrIO.out()).not.toContain(leakedHeader);
    expect(badHdrIO.err()).not.toContain(leakedHeader);

    // Pre-existing invalid config fails before writing anything.
    const brokenHome = makeTempDir("herald-mcp-broken-");
    writeConfig(brokenHome, { wsPort: "not-a-number", keepMe: true });
    const brokenBefore = readFileSync(join(brokenHome, "config.json"), "utf8");
    const brokenIO = makeIO();
    expect(
      await runCli(["--home", brokenHome, "mcp", "add", "ok", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"], brokenIO),
    ).toBe(1);
    expect(brokenIO.err()).toContain("Invalid config");
    expect(readFileSync(join(brokenHome, "config.json"), "utf8")).toBe(brokenBefore);
    expect(readdirSync(brokenHome).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});

describe("herald mcp remove / enable / disable", () => {
  test("enables, disables, and removes profile servers while preserving unknown keys", async () => {
    const home = makeTempDir("herald-mcp-mut-");
    writeConfig(home, {
      keepTop: "yes",
      mcpServers: [
        { name: "one", type: "http", url: "http://127.0.0.1:0/mcp", keepEntry: 123, enabled: true },
        { name: "two", type: "stdio", command: "/usr/bin/env", enabled: true },
      ],
    });

    const disableIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "disable", "one"], disableIO)).toBe(0);
    expect(disableIO.err()).toContain(RESTART_NOTE);
    expect((readRawConfig(home).mcpServers as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: "one",
      enabled: false,
      keepEntry: 123,
    });

    const enableIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "enable", "one"], enableIO)).toBe(0);
    expect(enableIO.err()).toContain(RESTART_NOTE);
    expect((readRawConfig(home).mcpServers as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: "one",
      enabled: true,
      keepEntry: 123,
    });

    const removeIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "remove", "one"], removeIO)).toBe(0);
    expect(removeIO.err()).toContain(RESTART_NOTE);
    const raw = readRawConfig(home);
    expect(raw.keepTop).toBe("yes");
    expect((raw.mcpServers as Array<{ name: string }>).map((s) => s.name)).toEqual(["two"]);

    const missingIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "remove", "one"], missingIO)).toBe(1);
    expect(missingIO.err()).toContain("not found");
  });

  test("disable --project clones a profile server as a disabled project override without mutating the profile entry", async () => {
    const home = makeTempDir("herald-mcp-proj-toggle-");
    writeConfig(home, {
      mcpServers: [{ name: "shared", type: "http", url: "http://127.0.0.1:0/mcp", enabled: true }],
      projects: [{ slug: "web", paths: [home], keepProject: true }],
    });

    const disableIO = makeIO();
    expect(await runCli(["--home", home, "mcp", "disable", "shared", "--project", "web"], disableIO)).toBe(0);
    expect(disableIO.err()).toContain(RESTART_NOTE);

    const raw = readRawConfig(home);
    expect((raw.mcpServers as Array<{ enabled: boolean }>)[0]!.enabled).toBe(true);
    const project = (raw.projects as Array<Record<string, unknown>>)[0]!;
    expect(project.keepProject).toBe(true);
    expect((project.mcpServers as Array<{ name: string; enabled: boolean }>)[0]).toMatchObject({
      name: "shared",
      enabled: false,
    });

    // Removing the project override succeeds; removing again refuses because
    // only the profile entry remains.
    const removeOverride = makeIO();
    expect(await runCli(["--home", home, "mcp", "remove", "shared", "--project", "web"], removeOverride)).toBe(0);
    const removeAgain = makeIO();
    expect(await runCli(["--home", home, "mcp", "remove", "shared", "--project", "web"], removeAgain)).toBe(1);
    expect(removeAgain.err()).toContain("not found");
    // And profile entry is still intact.
    expect((readRawConfig(home).mcpServers as Array<{ name: string }>)).toHaveLength(1);
  });
});

describe("herald mcp role guard", () => {
  test("refuses add, remove, enable, disable under every hub role without modifying config.json", async () => {
    const home = makeTempDir("herald-mcp-roles-");
    writeConfig(home, {
      mcpServers: [{ name: "alpha", type: "http", url: "http://127.0.0.1:0/mcp" }],
    });
    const before = readFileSync(join(home, "config.json"), "utf8");

    for (const role of ["worker", "judge", "reflector", "curator"]) {
      const env = { HOME: makeTempDir("herald-mcp-role-home-"), HERALD_ROLE: role };
      for (const argv of [
        ["--home", home, "mcp", "add", "beta", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"],
        ["--home", home, "mcp", "remove", "alpha"],
        ["--home", home, "mcp", "enable", "alpha"],
        ["--home", home, "mcp", "disable", "alpha"],
      ]) {
        const io = makeIO({ env });
        expect(await runCli(argv, io)).toBe(1);
        expect(io.err()).toContain(`HERALD_ROLE=${role}`);
        expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
      }
    }
  });
});

describe("herald mcp hot reload", () => {
  test("mcp add triggers best-effort POST /api/reload when daemon.token is present", async () => {
    const home = makeTempDir("herald-mcp-reload-");
    writeConfig(home, { wsPort: 47999 });
    writeFileSync(join(home, "daemon.token"), DEMO_DAEMON_VALUE, { mode: 0o600 });
    const calls: Array<{ url: string; method?: string; auth?: string | null }> = [];
    const io = makeIO({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(input), method: init?.method, auth: headers.get("authorization") });
        return new Response(
          JSON.stringify({
            ok: true,
            reloaded: ["config", "models", "projects", "mcp", "cron"],
            mcpCount: 1,
            projectCount: 0,
            cron: { ok: true, count: 0, added: [], removed: [], updated: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    expect(
      await runCli(
        ["--home", home, "mcp", "add", "docs", "--transport", "http", "--url", "http://127.0.0.1:0/mcp"],
        io,
      ),
    ).toBe(0);
    expect(calls).toEqual([
      { url: "http://127.0.0.1:47999/api/reload", method: "POST", auth: `Bearer ${DEMO_DAEMON_VALUE}` },
    ]);
    expect(io.err()).toContain("daemon reloaded");
  });
});
