import type * as acp from "@agentclientprotocol/sdk";
import type { AppConfig, McpRole, McpServerConfig } from "../config";
import { HUB_SECRET_ENV_KEYS } from "./env";

const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set(HUB_SECRET_ENV_KEYS);

type VarStatus = "set" | "missing" | "blocked";
type SecretsMap = Record<string, string | undefined>;

function isSecretSet(secrets: SecretsMap, name: string): boolean {
  if (!Object.hasOwn(secrets, name)) return false;
  const value = secrets[name];
  return value !== undefined && value.length > 0;
}

function serverTemplateStrings(server: McpServerConfig): string[] {
  if (server.type === "stdio") {
    return [...server.args, ...Object.values(server.env)];
  }
  return [server.url, ...Object.values(server.headers)];
}

function expandTemplate(
  value: string,
  secrets: SecretsMap,
  blocked: Set<string>,
  missing: Set<string>,
): string {
  // Single-pass replacement so a resolved secret containing `${...}` is never re-expanded.
  return value.replace(PLACEHOLDER_RE, (match, name: string) => {
    if (BLOCKED_ENV_KEYS.has(name)) {
      blocked.add(name);
      return match;
    }
    if (!isSecretSet(secrets, name)) {
      missing.add(name);
      return match;
    }
    return secrets[name]!;
  });
}

function formatSkipWarning(name: string, blocked: Set<string>, missing: Set<string>): string {
  const parts: string[] = [];
  if (blocked.size > 0) parts.push(`blocked env var(s): ${[...blocked].join(", ")}`);
  if (missing.size > 0) parts.push(`missing env var(s): ${[...missing].join(", ")}`);
  return `mcp server "${name}" skipped: ${parts.join("; ")}`;
}

/**
 * Merge profile-level and optional project-level MCP server configs by `name`.
 * Project entries replace matching profile entries in place (including
 * `enabled: false` to disable a server for one project) and new entries append.
 */
export function mergeMcpServers(
  profileServers: readonly McpServerConfig[],
  projectServers?: readonly McpServerConfig[],
): McpServerConfig[] {
  const merged = [...profileServers];
  if (projectServers === undefined || projectServers.length === 0) {
    return merged;
  }
  const indexByName = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    indexByName.set(merged[i]!.name, i);
  }
  for (const server of projectServers) {
    const existingIndex = indexByName.get(server.name);
    if (existingIndex !== undefined) {
      merged[existingIndex] = server;
    } else {
      indexByName.set(server.name, merged.length);
      merged.push(server);
    }
  }
  return merged;
}

/**
 * Resolve effective MCP servers for an ACP role (`hub`, `worker`, `judge`).
 * Expands `${VAR}` placeholders strictly from `secrets` (never `process.env`),
 * blocks `HUB_SECRET_ENV_KEYS`, keeps `stdio.command` unexpanded, and skips any
 * server with blocked or missing variables while emitting a redacted warning.
 */
export function resolveMcpServersForRole(opts: {
  config: Pick<AppConfig, "mcpServers">;
  secrets: SecretsMap;
  role: McpRole;
  project?: { mcpServers?: McpServerConfig[] };
  warn?: (msg: string) => void;
}): acp.McpServer[] {
  const effective = opts.project
    ? mergeMcpServers(opts.config.mcpServers, opts.project.mcpServers)
    : opts.config.mcpServers;

  const resolved: acp.McpServer[] = [];
  for (const server of effective) {
    if (!server.enabled || !server.roles.includes(opts.role)) {
      continue;
    }

    const blocked = new Set<string>();
    const missing = new Set<string>();

    if (server.type === "stdio") {
      const args = server.args.map((arg) => expandTemplate(arg, opts.secrets, blocked, missing));
      const env = Object.entries(server.env).map(([name, value]) => ({
        name,
        value: expandTemplate(value, opts.secrets, blocked, missing),
      }));
      if (blocked.size > 0 || missing.size > 0) {
        opts.warn?.(formatSkipWarning(server.name, blocked, missing));
        continue;
      }
      resolved.push({
        name: server.name,
        command: server.command,
        args,
        env,
      });
    } else {
      const url = expandTemplate(server.url, opts.secrets, blocked, missing);
      const headers = Object.entries(server.headers).map(([name, value]) => ({
        name,
        value: expandTemplate(value, opts.secrets, blocked, missing),
      }));
      if (blocked.size > 0 || missing.size > 0) {
        opts.warn?.(formatSkipWarning(server.name, blocked, missing));
        continue;
      }
      resolved.push({
        type: server.type,
        name: server.name,
        url,
        headers,
      });
    }
  }
  return resolved;
}

/**
 * Filter resolved ACP MCP servers against the agent's advertised capabilities.
 * `stdio` is part of the ACP baseline and is always kept; `http` and `sse`
 * require the matching flag on `capabilities.mcpCapabilities`.
 */
export function filterMcpServersByCapabilities(
  servers: readonly acp.McpServer[],
  capabilities?: acp.AgentCapabilities | null,
  warn?: (msg: string) => void,
): acp.McpServer[] {
  const mcpCaps = capabilities?.mcpCapabilities;
  const kept: acp.McpServer[] = [];
  for (const server of servers) {
    const serverType = "type" in server ? server.type : "stdio";
    if (serverType === "http" && mcpCaps?.http !== true) {
      warn?.(`mcp server "${server.name}" skipped: agent does not advertise http MCP capability`);
      continue;
    }
    if (serverType === "sse" && mcpCaps?.sse !== true) {
      warn?.(`mcp server "${server.name}" skipped: agent does not advertise sse MCP capability`);
      continue;
    }
    kept.push(server);
  }
  return kept;
}

/**
 * Inspect `${VAR}` placeholders referenced by `server` (excluding `stdio.command`)
 * and return their status (`set`, `missing`, or `blocked`) without secret values.
 */
export function formatMcpVarStatus(
  server: McpServerConfig,
  secrets: SecretsMap,
): Array<{ name: string; status: VarStatus }> {
  const seen = new Set<string>();
  const result: Array<{ name: string; status: VarStatus }> = [];
  for (const raw of serverTemplateStrings(server)) {
    for (const match of raw.matchAll(PLACEHOLDER_RE)) {
      const name = match[1]!;
      if (seen.has(name)) continue;
      seen.add(name);
      const status: VarStatus = BLOCKED_ENV_KEYS.has(name)
        ? "blocked"
        : isSecretSet(secrets, name)
          ? "set"
          : "missing";
      result.push({ name, status });
    }
  }
  return result;
}

/**
 * Count unique MCP server names enabled at profile level or in any project override.
 */
export function countEnabledMcpServers(config: Pick<AppConfig, "mcpServers" | "projects">): number {
  const names = new Set<string>();
  for (const server of config.mcpServers) {
    if (server.enabled) names.add(server.name);
  }
  for (const project of config.projects) {
    for (const server of project.mcpServers ?? []) {
      if (server.enabled) names.add(server.name);
    }
  }
  return names.size;
}
