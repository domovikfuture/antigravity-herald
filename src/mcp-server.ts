// Herald stdio MCP server (`herald mcp serve`, v0.9.0).
//
// Zero-dependency newline-delimited JSON-RPC 2.0 server over stdin/stdout that
// proxies tool calls to the running local Herald daemon over loopback HTTP
// with the profile's bearer token (`<home>/daemon.token`).
//
// Stdout hygiene invariant: NEVER write logs or diagnostics to stdout — stdout
// carries exclusively JSON-RPC messages. Errors go to stderr only.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { loadConfig } from "./config";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const HERALD_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "herald_list_projects",
    description: "List configured projects, default branches, worktreeSetup, and PR modes in Herald.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "herald_list_tasks",
    description: "List Kanban tasks in Herald with optional status, project, or wave filters.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter by task status (ready, in_progress, blocked, done, failed, cancelled)." },
        project: { type: "string", description: "Filter by project slug." },
        wave: { type: "string", description: "Filter by wave id." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of tasks to return (default 50)." },
      },
    },
  },
  {
    name: "herald_get_task",
    description: "Get full details for one Herald task, optionally including its diff snapshot and attempt history.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id (e.g. t_abc123def456)." },
        includeDiff: { type: "boolean", description: "Include saved or live git diff snapshot." },
        includeAttempts: { type: "boolean", description: "Include worker/judge/finalizer attempt history." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "herald_create_task",
    description: "Queue a new background Kanban task in Herald.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short task title." },
        body: { type: "string", description: "Detailed instructions and acceptance criteria." },
        project: { type: "string", description: "Configured project slug (or 'general' for non-git tasks)." },
        workflow: { type: "string", enum: ["single-pass", "gated"], description: "Task workflow mode." },
        complexity: { type: "string", enum: ["normal", "complex"], description: "Routing tier for worker model." },
        priority: { type: "integer", description: "Higher priority runs sooner." },
        waveId: { type: "string", description: "Optional wave id grouping related tasks." },
        branchName: { type: "string", description: "Optional explicit git branch name (defaults to herald/<taskId>)." },
        dependsOn: { type: "array", items: { type: "string" }, description: "Task ids that must finish first." },
      },
      required: ["title", "project"],
    },
  },
  {
    name: "herald_create_wave",
    description: "Atomically create a wave of interdependent tasks with DAG validation.",
    inputSchema: {
      type: "object",
      properties: {
        waveId: { type: "string", description: "Optional wave id (auto-generated when omitted)." },
        tasks: {
          type: "array",
          description: "Ordered list of tasks with symbolic `key` and optional `dependsOn` referencing other keys or existing task ids.",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
              project: { type: "string" },
              workflow: { type: "string", enum: ["single-pass", "gated"] },
              complexity: { type: "string", enum: ["normal", "complex"] },
              branchName: { type: "string" },
              priority: { type: "integer" },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["key", "title", "project"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "herald_list_waves",
    description: "List task waves and their completion progress counts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "herald_cancel_task",
    description: "Cancel a queued, active, or blocked task in Herald.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", description: "Task id to cancel." } },
      required: ["taskId"],
    },
  },
  {
    name: "herald_unblock_task",
    description: "Provide an answer to unblock a task waiting on human input.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Blocked task id." },
        answer: { type: "string", description: "Answer or guidance for the worker." },
      },
      required: ["taskId", "answer"],
    },
  },
  {
    name: "herald_search_memory",
    description: "Search Herald's project facts, memory, chat history, and tasks via FTS5.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results (default 15)." },
      },
      required: ["query"],
    },
  },
  {
    name: "herald_get_usage",
    description: "Get Antigravity 5-hour and weekly quota usage reported by the Herald daemon.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Force a live quota refresh instead of returning cached data." },
      },
    },
  },
  {
    name: "herald_stats",
    description: "Get operational analytics (tasks, PRs, judge first-pass rate, durations, per-project and per-model breakdown).",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 365, description: "Lookback window in days (default 7)." },
      },
    },
  },
  {
    name: "herald_sleep",
    description: "Read or update system sleep prevention mode (off, while-busy, or always) on the running Herald daemon.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["off", "while-busy", "always"],
          description: "Optional new preventSleep mode. Omit to read the current mode and active inhibitor status.",
        },
      },
    },
  },
];

export interface HeraldMcpServerOptions {
  homeDir: string;
  baseUrl?: string;
  token?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  onError?: (message: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function readTokenFile(homeDir: string): string | null {
  const tokenPath = path.join(homeDir, "daemon.token");
  if (!existsSync(tokenPath)) return null;
  try {
    const token = readFileSync(tokenPath, "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function resolveBaseUrl(homeDir: string, override?: string): string {
  if (override && override.trim().length > 0) return override.replace(/\/+$/, "");
  try {
    const { config } = loadConfig(homeDir);
    return `http://127.0.0.1:${config.wsPort}`;
  } catch {
    return "http://127.0.0.1:47310";
  }
}

function textResult(data: unknown, isError = false): Record<string, unknown> {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Handles one JSON-RPC request object and returns a response object (or null for notifications). */
export function createHeraldMcpHandler(opts: HeraldMcpServerOptions) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = resolveBaseUrl(opts.homeDir, opts.baseUrl);
  let cachedToken: string | null = opts.token ?? readTokenFile(opts.homeDir);

  const daemonFetch = async (
    apiPath: string,
    init?: { method?: string; body?: unknown },
    retried = false,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
    if (!cachedToken) {
      cachedToken = opts.token ?? readTokenFile(opts.homeDir);
    }
    if (!cachedToken) {
      return {
        ok: false,
        error: `Herald daemon token not found at ${path.join(opts.homeDir, "daemon.token")}. Is the Herald daemon running?`,
      };
    }

    let res: Response;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${cachedToken}`,
      };
      if (init?.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      res = await fetchImpl(`${baseUrl}${apiPath}`, {
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        error: `Herald daemon is not reachable at ${baseUrl} (${errorMessage(err)}). Start it with \`herald daemon\` or \`herald service install\`.`,
      };
    }

    if (res.status === 401 && !retried && opts.token === undefined) {
      cachedToken = readTokenFile(opts.homeDir);
      if (cachedToken) return daemonFetch(apiPath, init, true);
    }

    const rawText = await res.text();
    let parsed: unknown = rawText;
    try {
      parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
    } catch {
      // Keep plain text.
    }
    if (!res.ok) {
      return {
        ok: false,
        error: `Herald API ${res.status}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`,
      };
    }
    return { ok: true, data: parsed };
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    switch (name) {
      case "herald_list_projects": {
        const res = await daemonFetch("/api/config");
        if (!res.ok) return textResult(res.error, true);
        const cfg = (res.data ?? {}) as { projects?: unknown[] };
        return textResult({ projects: cfg.projects ?? [] });
      }
      case "herald_list_tasks": {
        const qs = new URLSearchParams();
        if (typeof args.status === "string" && args.status.trim()) qs.set("status", args.status.trim());
        if (typeof args.project === "string" && args.project.trim()) qs.set("project", args.project.trim());
        if (typeof args.wave === "string" && args.wave.trim()) qs.set("wave", args.wave.trim());
        const suffix = qs.toString();
        const res = await daemonFetch(`/api/tasks${suffix ? `?${suffix}` : ""}`);
        if (!res.ok) return textResult(res.error, true);
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(200, Math.floor(args.limit)) : 50;
        if (res.data && typeof res.data === "object" && Array.isArray((res.data as { tasks?: unknown[] }).tasks)) {
          const tasks = (res.data as { tasks: unknown[] }).tasks.slice(0, limit);
          return textResult({ tasks, count: tasks.length });
        }
        return textResult(res.data);
      }
      case "herald_get_task": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) return textResult("taskId is required", true);
        const res = await daemonFetch(`/api/tasks/${encodeURIComponent(taskId)}`);
        if (!res.ok) return textResult(res.error, true);
        const out: Record<string, unknown> =
          res.data && typeof res.data === "object" ? { ...(res.data as Record<string, unknown>) } : { data: res.data };
        if (args.includeDiff === true) {
          const diffRes = await daemonFetch(`/api/tasks/${encodeURIComponent(taskId)}/diff`);
          out.diff = diffRes.ok ? diffRes.data : { available: false, error: diffRes.error };
        }
        if (args.includeAttempts === true && !Array.isArray(out.attempts)) {
          const attRes = await daemonFetch(`/api/tasks/${encodeURIComponent(taskId)}/attempts`);
          if (attRes.ok && attRes.data && typeof attRes.data === "object") {
            out.attempts = (attRes.data as { attempts?: unknown }).attempts ?? attRes.data;
          }
        }
        return textResult(out);
      }
      case "herald_create_task": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const project = typeof args.project === "string" ? args.project.trim() : "";
        if (!title || !project) return textResult("title and project are required", true);
        const body: Record<string, unknown> = {
          title,
          projectSlug: project,
          ...(typeof args.body === "string" ? { body: args.body } : {}),
          ...(typeof args.workflow === "string" ? { workflow: args.workflow } : {}),
          ...(typeof args.complexity === "string" ? { complexity: args.complexity } : {}),
          ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
          ...(typeof args.waveId === "string" ? { waveId: args.waveId } : {}),
          ...(typeof args.branchName === "string" ? { branchName: args.branchName } : {}),
          ...(Array.isArray(args.dependsOn) ? { dependsOn: args.dependsOn } : {}),
        };
        const res = await daemonFetch("/api/tasks", { method: "POST", body });
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_create_wave": {
        if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
          return textResult("tasks array must be non-empty", true);
        }
        const tasks = args.tasks.map((raw) => {
          const item = (raw ?? {}) as Record<string, unknown>;
          return {
            key: item.key,
            title: item.title,
            projectSlug: item.project ?? item.projectSlug,
            ...(typeof item.body === "string" ? { body: item.body } : {}),
            ...(typeof item.workflow === "string" ? { workflow: item.workflow } : {}),
            ...(typeof item.complexity === "string" ? { complexity: item.complexity } : {}),
            ...(typeof item.branchName === "string" ? { branchName: item.branchName } : {}),
            ...(typeof item.priority === "number" ? { priority: item.priority } : {}),
            ...(Array.isArray(item.dependsOn) ? { dependsOn: item.dependsOn } : {}),
          };
        });
        const payload: Record<string, unknown> = {
          ...(typeof args.waveId === "string" && args.waveId.trim() ? { waveId: args.waveId.trim() } : {}),
          tasks,
        };
        const res = await daemonFetch("/api/waves", { method: "POST", body: payload });
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_list_waves": {
        const res = await daemonFetch("/api/waves");
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_cancel_task": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) return textResult("taskId is required", true);
        const res = await daemonFetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", body: {} });
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_unblock_task": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        const answer = typeof args.answer === "string" ? args.answer.trim() : "";
        if (!taskId || !answer) return textResult("taskId and answer are required", true);
        const res = await daemonFetch(`/api/tasks/${encodeURIComponent(taskId)}/unblock`, {
          method: "POST",
          body: { answer },
        });
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_search_memory": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return textResult("query is required", true);
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 15;
        const qs = new URLSearchParams({ q: query, limit: String(limit) });
        const res = await daemonFetch(`/api/search?${qs.toString()}`);
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_get_usage": {
        const refresh = args.refresh === true ? "?refresh=1" : "";
        const res = await daemonFetch(`/api/usage${refresh}`);
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_stats": {
        const rawDays = args.days;
        let days = 7;
        if (rawDays !== undefined) {
          if (typeof rawDays !== "number" || !Number.isInteger(rawDays) || rawDays < 1 || rawDays > 365) {
            return textResult("days must be an integer between 1 and 365", true);
          }
          days = rawDays;
        }
        const res = await daemonFetch(`/api/analytics?days=${days}`);
        return res.ok ? textResult(res.data) : textResult(res.error, true);
      }
      case "herald_sleep": {
        const mode = args.mode;
        if (mode === undefined) {
          const res = await daemonFetch("/api/config");
          if (!res.ok) return textResult(res.error, true);
          const runtime = ((res.data ?? {}) as { runtime?: { preventSleep?: string; sleepInhibitorActive?: boolean } }).runtime;
          return textResult({
            preventSleep: runtime?.preventSleep ?? "off",
            sleepInhibitorActive: Boolean(runtime?.sleepInhibitorActive),
          });
        }
        if (mode !== "off" && mode !== "while-busy" && mode !== "always") {
          return textResult("mode must be one of: off, while-busy, always", true);
        }
        const res = await daemonFetch("/api/config", { method: "PATCH", body: { preventSleep: mode } });
        if (!res.ok) return textResult(res.error, true);
        const cfgObj = (res.data ?? {}) as {
          config?: { runtime?: { preventSleep?: string; sleepInhibitorActive?: boolean } };
          runtime?: { preventSleep?: string; sleepInhibitorActive?: boolean };
        };
        const runtime = cfgObj.config?.runtime ?? cfgObj.runtime;
        return textResult({
          preventSleep: runtime?.preventSleep ?? mode,
          sleepInhibitorActive: Boolean(runtime?.sleepInhibitorActive),
        });
      }
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
    }
  };

  return async (req: JsonRpcRequest): Promise<Record<string, unknown> | null> => {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;
    const method = req.method;

    // Notifications carry no `id` and never receive a response.
    if (!hasId || method === "notifications/initialized" || method === "initialized") {
      return null;
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion =
            typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05";
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: requestedVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "herald", version: CLI_VERSION },
            },
          };
        }
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return { jsonrpc: "2.0", id, result: { tools: HERALD_MCP_TOOLS } };
        case "tools/call": {
          const params = req.params ?? {};
          const name = typeof params.name === "string" ? params.name : "";
          const rawArgs = params.arguments;
          const args =
            rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : {};
          if (!name) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
          }
          const result = await callTool(name, args);
          return { jsonrpc: "2.0", id, result };
        }
        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${String(method ?? "")}` },
          };
      }
    } catch (err) {
      const code = typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : -32603;
      return {
        jsonrpc: "2.0",
        id,
        error: { code, message: errorMessage(err) },
      };
    }
  };
}

/** Runs the stdio MCP server loop until stdin closes. */
export async function runHeraldMcpServer(opts: HeraldMcpServerOptions): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const handle = createHeraldMcpHandler(opts);
  const onError = opts.onError ?? ((msg: string) => process.stderr.write(`${msg}\n`));

  const writeMsg = (msg: Record<string, unknown>): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  let buffer = "";
  const pending: Promise<void>[] = [];

  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: JsonRpcRequest;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        writeMsg({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }
      parsed = raw as JsonRpcRequest;
    } catch {
      writeMsg({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const work = handle(parsed)
      .then((res) => {
        if (res !== null) writeMsg(res);
      })
      .catch((err) => {
        onError(`herald mcp serve error: ${errorMessage(err)}`);
      });
    pending.push(work);
  };

  await new Promise<void>((resolve) => {
    const stream = input as unknown as NodeJS.EventEmitter & { setEncoding?: (enc: BufferEncoding) => void };
    stream.setEncoding?.("utf8");
    stream.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        processLine(line);
        idx = buffer.indexOf("\n");
      }
    });
    stream.on("end", () => {
      if (buffer.trim().length > 0) processLine(buffer);
      void Promise.allSettled(pending).then(() => resolve());
    });
    stream.on("error", () => {
      void Promise.allSettled(pending).then(() => resolve());
    });
  });
}
