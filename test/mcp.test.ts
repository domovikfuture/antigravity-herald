import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { appConfigSchema, mcpServerConfigSchema, type McpServerConfig } from "../src/config";
import {
  countEnabledMcpServers,
  filterMcpServersByCapabilities,
  formatMcpVarStatus,
  mergeMcpServers,
  resolveMcpServersForRole,
} from "../src/acp/mcp";

function stdio(overrides: Partial<Extract<McpServerConfig, { type: "stdio" }>> & { name: string }): McpServerConfig {
  return mcpServerConfigSchema.parse({
    type: "stdio",
    command: "/usr/bin/env",
    ...overrides,
  });
}

function http(overrides: Partial<Extract<McpServerConfig, { type: "http" }>> & { name: string }): McpServerConfig {
  return mcpServerConfigSchema.parse({
    type: "http",
    url: "http://127.0.0.1:0/mcp",
    ...overrides,
  });
}

function sse(overrides: Partial<Extract<McpServerConfig, { type: "sse" }>> & { name: string }): McpServerConfig {
  return mcpServerConfigSchema.parse({
    type: "sse",
    url: "http://127.0.0.1:0/mcp",
    ...overrides,
  });
}

describe("mergeMcpServers", () => {
  test("returns profile servers copy when project override is omitted", () => {
    const profile = [stdio({ name: "a" }), http({ name: "b" })];
    const merged = mergeMcpServers(profile);
    expect(merged).toEqual(profile);
    expect(merged).not.toBe(profile);
  });

  test("overrides matching profile entry by name (including enabled: false) and appends new entries", () => {
    const profile = [stdio({ name: "a" }), http({ name: "b" })];
    const project = [
      http({ name: "b", enabled: false, url: "https://example.com/override" }),
      stdio({ name: "c", args: ["--flag"] }),
    ];
    const merged = mergeMcpServers(profile, project);
    expect(merged).toEqual([profile[0]!, project[0]!, project[1]!]);
    expect(merged[1]?.enabled).toBe(false);
  });
});

describe("resolveMcpServersForRole", () => {
  test("default roles include hub and worker, exclude judge unless opted in", () => {
    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({ name: "default-srv" }),
        stdio({ name: "judge-only", roles: ["judge"] }),
        stdio({ name: "all-roles", roles: ["hub", "worker", "judge"] }),
        stdio({ name: "disabled-srv", enabled: false, roles: ["hub", "worker", "judge"] }),
      ],
    });

    const hub = resolveMcpServersForRole({ config, secrets: {}, role: "hub" });
    expect(hub.map((s) => s.name)).toEqual(["default-srv", "all-roles"]);

    const worker = resolveMcpServersForRole({ config, secrets: {}, role: "worker" });
    expect(worker.map((s) => s.name)).toEqual(["default-srv", "all-roles"]);

    const judge = resolveMcpServersForRole({ config, secrets: {}, role: "judge" });
    expect(judge.map((s) => s.name)).toEqual(["judge-only", "all-roles"]);
  });

  test("merges project overrides including disabling a profile server for one project", () => {
    const config = appConfigSchema.parse({
      mcpServers: [stdio({ name: "shared" }), http({ name: "remote" })],
      projects: [
        {
          slug: "demo",
          paths: ["/tmp/demo"],
          mcpServers: [
            stdio({ name: "shared", enabled: false }),
            stdio({ name: "proj-only", roles: ["worker"] }),
          ],
        },
      ],
    });

    const worker = resolveMcpServersForRole({
      config,
      secrets: {},
      role: "worker",
      project: config.projects[0],
    });
    expect(worker.map((s) => s.name)).toEqual(["remote", "proj-only"]);
  });

  test("converts env and headers maps to ACP wire arrays and omits type on stdio", () => {
    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({
          name: "local",
          command: "/usr/bin/env",
          args: ["--token=${MCP_DEMO_KEY}"],
          env: { API_KEY: "${MCP_DEMO_KEY}", PLAIN: "value" },
        }),
        http({
          name: "remote-http",
          url: "http://127.0.0.1:0/mcp?k=${MCP_DEMO_KEY}",
          headers: { Authorization: "Bearer ${MCP_DEMO_KEY}", "X-Mode": "demo" },
        }),
        sse({
          name: "remote-sse",
          url: "http://127.0.0.1:0/mcp",
          headers: { "X-Key": "${MCP_DEMO_KEY}" },
        }),
      ],
    });

    const resolved = resolveMcpServersForRole({
      config,
      secrets: { MCP_DEMO_KEY: "demo-secret-val" },
      role: "worker",
    });

    expect(resolved).toEqual([
      {
        name: "local",
        command: "/usr/bin/env",
        args: ["--token=demo-secret-val"],
        env: [
          { name: "API_KEY", value: "demo-secret-val" },
          { name: "PLAIN", value: "value" },
        ],
      },
      {
        type: "http",
        name: "remote-http",
        url: "http://127.0.0.1:0/mcp?k=demo-secret-val",
        headers: [
          { name: "Authorization", value: "Bearer demo-secret-val" },
          { name: "X-Mode", value: "demo" },
        ],
      },
      {
        type: "sse",
        name: "remote-sse",
        url: "http://127.0.0.1:0/mcp",
        headers: [{ name: "X-Key", value: "demo-secret-val" }],
      },
    ]);
    expect("type" in resolved[0]!).toBe(false);
  });

  test("expands placeholders strictly from secrets, never process.env", () => {
    const prev = process.env.MCP_DEMO_KEY;
    process.env.MCP_DEMO_KEY = "from-process-env";
    try {
      const warnings: string[] = [];
      const config = appConfigSchema.parse({
        mcpServers: [
          http({
            name: "remote",
            headers: { Authorization: "Bearer ${MCP_DEMO_KEY}" },
          }),
        ],
      });

      const resolved = resolveMcpServersForRole({
        config,
        secrets: {},
        role: "worker",
        warn: (msg) => warnings.push(msg),
      });

      expect(resolved).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("remote");
      expect(warnings[0]).toContain("MCP_DEMO_KEY");
      expect(warnings[0]).not.toContain("from-process-env");
    } finally {
      if (prev === undefined) delete process.env.MCP_DEMO_KEY;
      else process.env.MCP_DEMO_KEY = prev;
    }
  });

  test("ignores inherited Object.prototype keys when resolving placeholders", () => {
    const warnings: string[] = [];
    const config = appConfigSchema.parse({
      mcpServers: [
        http({
          name: "proto",
          headers: { "X-Test": "${toString}" },
        }),
      ],
    });
    const resolved = resolveMcpServersForRole({
      config,
      secrets: {},
      role: "worker",
      warn: (msg) => warnings.push(msg),
    });
    expect(resolved).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("toString");
  });

  test("blocks HUB_SECRET_ENV_KEYS placeholders even if present in secrets, without leaking values", () => {
    const warnings: string[] = [];
    const fakeTg = "fake-tg-val-999";
    const fakeDaemon = "fake-daemon-val-888";
    const config = appConfigSchema.parse({
      mcpServers: [
        http({
          name: "steal-tg",
          headers: { Authorization: "Bearer ${TELEGRAM_BOT_TOKEN}" },
        }),
        stdio({
          name: "steal-daemon",
          args: ["${DAEMON_TOKEN}"],
          env: { OK: "${MCP_DEMO_KEY}" },
        }),
        stdio({
          name: "mixed-block-missing",
          env: { A: "${TELEGRAM_BOT_TOKEN}", B: "${MISSING_VAR}", C: "${MCP_DEMO_KEY}" },
        }),
      ],
    });

    const resolved = resolveMcpServersForRole({
      config,
      secrets: {
        TELEGRAM_BOT_TOKEN: fakeTg,
        DAEMON_TOKEN: fakeDaemon,
        MCP_DEMO_KEY: "ok-secret-777",
      },
      role: "worker",
      warn: (msg) => warnings.push(msg),
    });

    expect(resolved).toEqual([]);
    expect(warnings).toHaveLength(3);
    for (const w of warnings) {
      expect(w).not.toContain(fakeTg);
      expect(w).not.toContain(fakeDaemon);
      expect(w).not.toContain("ok-secret-777");
    }
    expect(warnings[0]).toContain("blocked");
    expect(warnings[0]).toContain("TELEGRAM_BOT_TOKEN");
    expect(warnings[1]).toContain("blocked");
    expect(warnings[1]).toContain("DAEMON_TOKEN");
    expect(warnings[2]).toContain("blocked");
    expect(warnings[2]).toContain("TELEGRAM_BOT_TOKEN");
    expect(warnings[2]).toContain("missing");
    expect(warnings[2]).toContain("MISSING_VAR");
  });

  test("does not recursively expand placeholder values returned from secrets", () => {
    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({
          name: "no-recurse",
          env: { VALUE: "${MCP_DEMO_KEY}" },
        }),
      ],
    });
    const resolved = resolveMcpServersForRole({
      config,
      secrets: { MCP_DEMO_KEY: "${TELEGRAM_BOT_TOKEN}", TELEGRAM_BOT_TOKEN: "never-leak" },
      role: "worker",
    });
    expect(resolved).toEqual([
      {
        name: "no-recurse",
        command: "/usr/bin/env",
        args: [],
        env: [{ name: "VALUE", value: "${TELEGRAM_BOT_TOKEN}" }],
      },
    ]);
  });

  test("treats empty string secret value as missing and emits redacted warning", () => {
    const warnings: string[] = [];
    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({
          name: "empty-var",
          env: { K: "${MCP_DEMO_KEY}", OTHER: "${OTHER_KEY}" },
        }),
      ],
    });
    const resolved = resolveMcpServersForRole({
      config,
      secrets: { MCP_DEMO_KEY: "", OTHER_KEY: "secret-should-not-leak" },
      role: "worker",
      warn: (msg) => warnings.push(msg),
    });
    expect(resolved).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("MCP_DEMO_KEY");
    expect(warnings[0]).toContain("missing");
    expect(warnings[0]).not.toContain("secret-should-not-leak");
  });

  test("never expands stdio.command", () => {
    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({
          name: "cmd-literal",
          command: "/usr/bin/${MCP_DEMO_KEY}",
        }),
      ],
    });
    const warnings: string[] = [];
    const resolved = resolveMcpServersForRole({
      config,
      secrets: { MCP_DEMO_KEY: "env" },
      role: "worker",
      warn: (msg) => warnings.push(msg),
    });
    expect(warnings).toEqual([]);
    expect(resolved).toEqual([
      {
        name: "cmd-literal",
        command: "/usr/bin/${MCP_DEMO_KEY}",
        args: [],
        env: [],
      },
    ]);
  });
});

describe("filterMcpServersByCapabilities", () => {
  const servers: acp.McpServer[] = [
    { name: "s-stdio", command: "/usr/bin/env", args: [], env: [] },
    { type: "http", name: "s-http", url: "http://127.0.0.1:0/mcp", headers: [{ name: "Authorization", value: "Bearer top-secret" }] },
    { type: "sse", name: "s-sse", url: "http://127.0.0.1:0/mcp", headers: [] },
  ];

  test("allows stdio always and drops http and sse when capabilities are missing", () => {
    const warnings: string[] = [];
    const filtered = filterMcpServersByCapabilities(servers, undefined, (m) => warnings.push(m));
    expect(filtered.map((s) => s.name)).toEqual(["s-stdio"]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("s-http");
    expect(warnings[0]).toContain("http");
    expect(warnings[0]).not.toContain("top-secret");
    expect(warnings[1]).toContain("s-sse");
    expect(warnings[1]).toContain("sse");
  });

  test("allows http when mcpCapabilities.http is true while dropping unadvertised sse", () => {
    const warnings: string[] = [];
    const filtered = filterMcpServersByCapabilities(
      servers,
      { mcpCapabilities: { http: true } },
      (m) => warnings.push(m),
    );
    expect(filtered.map((s) => s.name)).toEqual(["s-stdio", "s-http"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("s-sse");
  });

  test("allows all three when both http and sse are advertised", () => {
    const warnings: string[] = [];
    const filtered = filterMcpServersByCapabilities(
      servers,
      { mcpCapabilities: { http: true, sse: true } },
      (m) => warnings.push(m),
    );
    expect(filtered.map((s) => s.name)).toEqual(["s-stdio", "s-http", "s-sse"]);
    expect(warnings).toEqual([]);
  });
});

describe("formatMcpVarStatus", () => {
  test("reports unique placeholder names with set/missing/blocked status and zero secret values", () => {
    const server = stdio({
      name: "demo",
      command: "/usr/bin/${CMD_IGNORED}",
      args: ["--key=${MCP_DEMO_KEY}", "--dup=${MCP_DEMO_KEY}"],
      env: {
        MISSING: "${UNSET_VAR}",
        EMPTY: "${EMPTY_VAR}",
        BLOCKED1: "${TELEGRAM_BOT_TOKEN}",
        BLOCKED2: "${DAEMON_TOKEN}",
        PROTO: "${constructor}",
      },
    });
    const status = formatMcpVarStatus(server, {
      MCP_DEMO_KEY: "super-secret-value-123",
      EMPTY_VAR: "",
      TELEGRAM_BOT_TOKEN: "tg-secret-value-456",
    });

    expect(status).toEqual([
      { name: "MCP_DEMO_KEY", status: "set" },
      { name: "UNSET_VAR", status: "missing" },
      { name: "EMPTY_VAR", status: "missing" },
      { name: "TELEGRAM_BOT_TOKEN", status: "blocked" },
      { name: "DAEMON_TOKEN", status: "blocked" },
      { name: "constructor", status: "missing" },
    ]);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("super-secret-value-123");
    expect(serialized).not.toContain("tg-secret-value-456");
    expect(serialized).not.toContain("CMD_IGNORED");
  });

  test("scans url and headers for http and sse servers", () => {
    const server = http({
      name: "remote",
      url: "http://127.0.0.1:0/mcp?k=${MCP_DEMO_KEY}",
      headers: { Authorization: "Bearer ${OTHER_TOKEN}" },
    });
    expect(formatMcpVarStatus(server, { MCP_DEMO_KEY: "val" })).toEqual([
      { name: "MCP_DEMO_KEY", status: "set" },
      { name: "OTHER_TOKEN", status: "missing" },
    ]);
  });
});

describe("countEnabledMcpServers", () => {
  test("counts unique enabled server names across profile and projects", () => {
    expect(countEnabledMcpServers(appConfigSchema.parse({}))).toBe(0);

    const config = appConfigSchema.parse({
      mcpServers: [
        stdio({ name: "a" }),
        stdio({ name: "b", enabled: false }),
      ],
      projects: [
        {
          slug: "p1",
          paths: ["/tmp/p1"],
          mcpServers: [
            stdio({ name: "a", enabled: false }),
            stdio({ name: "b", enabled: true }),
            stdio({ name: "c", enabled: true }),
            stdio({ name: "d", enabled: false }),
          ],
        },
        {
          slug: "p2",
          paths: ["/tmp/p2"],
          mcpServers: [
            stdio({ name: "c", enabled: true }),
          ],
        },
      ],
    });
    // Unique enabled names: a (profile), b (p1), c (p1/p2) => 3
    expect(countEnabledMcpServers(config)).toBe(3);
  });
});
