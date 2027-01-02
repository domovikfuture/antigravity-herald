// Inline scrollback Terminal TUI engine (`herald chat`) with Arctic Slate &
// Indigo theming, synchronized bottom live dock, interactive `/` slash palette,
// interactive bordered approval card, Kitty/modifyOtherKeys Shift+Enter support,
// per-tool elapsed timers, and local commands (`/tasks`, `/ui`, `/status`,
// `/copy`, `/clear`). Zero alt-screen (`\x1b[?1049h`) and zero mouse tracking.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildRecorderArgs, detectTuiRecorder } from "../stt";
import { formatHubSessionLine, isHubChatCommand, type HandleResult, type HubEvent, type HubSessionStats } from "../hub/orchestrator";
import { parsePreventSleepArg } from "../service/sleep-inhibitor";
import type { ApprovalRecord, TaskRecord, TaskStatus } from "../kanban/state";
import { formatPermissionRuleLabel, formatSmartCommandPreview, type ApprovalScope, type PermissionRuleSpec } from "../acp/permissions";
import type { ParsedUsageSnapshot } from "../acp/usage";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  type Attachment,
  checkDeliverableFile,
  describeAttachment,
  formatBytes,
} from "../media";
import { CLI_VERSION } from "../version";
import {
  BRACKETED_PASTE_DISABLE,
  BRACKETED_PASTE_ENABLE,
  CHAT_EXIT_DISCONNECTED,
  CHAT_EXIT_OK,
  TRAILING_GRACE_MS,
  createMessageDeduper,
  formatToolCallSummary,
  nextReconnectDelayMs,
  parseChatInput,
  type CliChatOptions,
} from "./cli-chat";
import {
  renderHelpCard,
  renderPickerCard,
  renderTasksCard,
  renderUsageCard,
  renderWelcomeBanner,
  type BannerData,
  type TuiPickerState,
} from "./tui-banner";
import { MultiLineEditor, createKeyParser, type TuiKey } from "./tui-editor";
import {
  detectImageProtocol,
  extractLocalImagePathsFromMarkdown,
  extractPastedFilePaths,
  renderInlineTerminalImage,
  saveClipboardImageMac,
} from "./tui-images";
import {
  renderMarkdownLines,
  sanitizeSingleLine,
  stripTerminalEscapes,
  truncateAnsi,
  visibleWidth,
  wrapAnsiLine,
} from "./tui-markdown";
import {
  createTheme,
  detectColorDepth,
  formatDuration,
  isSystemNotice,
  type TuiTheme,
} from "./tui-theme";

export { renderMarkdownLines, stripTerminalEscapes, visibleWidth, wrapAnsiLine };

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

export interface TuiToolCall {
  id: string;
  summary: string;
  status: "active" | "done";
  startedAtMs?: number;
  endedAtMs?: number;
}

export type TuiItem =
  | { kind: "user"; source: string; content: string; files?: string[] }
  | {
      kind: "assistant";
      content: string;
      streaming?: boolean;
      toolCalls?: TuiToolCall[];
      files?: string[];
    }
  | { kind: "system"; content: string }
  | { kind: "error"; content: string };

export interface TuiActiveTask {
  id: string;
  title: string;
  projectSlug: string;
  startedAt: number | null;
  phase?: string;
  lastTool?: string | null;
  lastActivityAt?: number;
}

export type TuiApprovalRecord = ApprovalRecord & {
  reason?: string;
  supervisorReason?: string;
  suggestedRule?: PermissionRuleSpec | null;
};

export interface TuiState {
  profile: string;
  version?: string;
  executionMode?: string;
  maxInProgress?: number;
  quotaFloorPct?: number;
  updateAvailable?: { current: string; latest: string } | null;
  models?: { hub: string; worker: string; judge: string };
  skillsCount?: number;
  skills?: Array<{ name: string; description: string; scope: string }>;
  mcpCount?: number;
  projects?: Array<{ slug: string; name: string; defaultBranch: string }>;
  activeTasks?: TuiActiveTask[];
  hubSession?: HubSessionStats | null;
  connected: boolean;
  reconnecting: boolean;
  reconnectDelayMs: number | null;
  telegramEnabled: boolean;
  counts: Partial<Record<TaskStatus, number>>;
  items: TuiItem[];
  pendingApprovals: TuiApprovalRecord[];
  busy: boolean;
  activeTool: string | null;
  activeToolStartedAtMs?: number | null;
  localActivity?: string | null;
  localActivityStartedAtMs?: number | null;
  spinnerFrame: number;
  queuedCount: number;
  attachments: Attachment[];
  scrollOffset: number;
  expandedTools?: boolean;
  escClearArmed?: boolean;
  recordingVoice?: { startedAtMs: number } | null;
  voiceAvailable?: boolean;
  streamingItem?: Extract<TuiItem, { kind: "assistant" }> | null;
  picker?: TuiPickerState | null;
}

export interface TuiCommandEntry {
  cmd: string;
  description: string;
  needsArgs?: boolean;
  isSkill?: boolean;
}

export const TUI_COMMAND_CATALOG: ReadonlyArray<TuiCommandEntry> = [
  { cmd: "/tasks", description: "Show Kanban board summary" },
  { cmd: "/task", description: "Watch live worker output (/task watch <id> | unwatch)", needsArgs: true },
  { cmd: "/ui", description: "Open Web UI in browser" },
  { cmd: "/status", description: "Show live daemon & board summary" },
  { cmd: "/copy", description: "Copy last reply to clipboard" },
  { cmd: "/voice", description: "Record voice note and transcribe (Ctrl+R)" },
  { cmd: "/new", description: "Start fresh hub session" },
  { cmd: "/stop", description: "Cancel active turn & clear queue" },
  { cmd: "/usage", description: "Show Antigravity quota & reset times" },
  { cmd: "/skills", description: "List loaded skills" },
  { cmd: "/loop", description: "Manage scheduled cron jobs", needsArgs: true },
  { cmd: "/search", description: "Search chat & task history", needsArgs: true },
  { cmd: "/model", description: "Pick or switch hub model" },
  { cmd: "/intake", description: "Decompose a goal into a proposed wave plan", needsArgs: true },
  { cmd: "/permissions", description: "Pick or switch permission mode" },
  { cmd: "/parallel", description: "Configure max parallel Kanban tasks (1–5)" },
  { cmd: "/quota-floor", description: "Pause dispatcher when Gemini quota drops below N% (0–95)" },
  { cmd: "/sandbox", description: "Show or toggle OS-level worker sandbox (off|os)" },
  { cmd: "/budget", description: "Show or set daily task budget (0–1000, 0 = unlimited)" },
  { cmd: "/sleep", description: "Prevent Mac/Linux sleep (off | while-busy | always)" },
  { cmd: "/update", description: "Check for updates (/update now to install & restart)" },
  { cmd: "/retro", description: "Show operational retrospective (/retro [days])" },
  { cmd: "/doctor", description: "Run lightweight environment & daemon health checks" },
  { cmd: "/approve", description: "Approve pending action", needsArgs: true },
  { cmd: "/a", description: "Approve pending action (alias)", needsArgs: true },
  { cmd: "/deny", description: "Deny pending action", needsArgs: true },
  { cmd: "/d", description: "Deny pending action (alias)", needsArgs: true },
  { cmd: "/attach", description: "Attach a local file to next message", needsArgs: true },
  { cmd: "/clear", description: "Clear screen & reprint banner" },
  { cmd: "/help", description: "Show keybindings & commands" },
  { cmd: "/exit", description: "Exit Herald chat" },
  { cmd: "/quit", description: "Exit Herald chat" },
  { cmd: "/q", description: "Exit Herald chat" },
];

export const TUI_SLASH_COMMANDS: readonly string[] = TUI_COMMAND_CATALOG.map((entry) => entry.cmd);

const KITTY_KEYBOARD_ENABLE = "\x1b[>1u";
const KITTY_KEYBOARD_DISABLE = "\x1b[<u";
const MODIFY_OTHER_KEYS_ENABLE = "\x1b[>4;2m";
const MODIFY_OTHER_KEYS_DISABLE = "\x1b[>4;0m";
const DECAWM_DISABLE = "\x1b[?7l";
const DECAWM_ENABLE = "\x1b[?7h";
const terminalModesEnable = (): string =>
  `${BRACKETED_PASTE_ENABLE}${KITTY_KEYBOARD_ENABLE}${MODIFY_OTHER_KEYS_ENABLE}`;
const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";
const CLEAR_SCREEN_HOME = "\x1b[2J\x1b[H";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 120;
const RENDER_COALESCE_MS = 16;
const STATUS_POLL_INTERVAL_MS = 5_000;
const STARTUP_FALLBACK_MS = 400;
const MAX_EDITOR_ROWS = 6;
const MAX_SLASH_PICKER_ROWS = 6;
const INITIAL_HISTORY_LIMIT = 30;
/** Default grace window after an approval card first renders before bare shortcuts activate. */
export const DEFAULT_APPROVAL_GRACE_MS = 400;
const MAX_RESOLVED_APPROVAL_IDS = 200;
const DONE_TOOL_STATUSES = new Set(["completed", "done", "failed", "cancelled", "canceled", "error"]);

/**
 * Extracts the approval ID from a background worker's `Approval needed for …`
 * system notice, or returns `null` for any other message.
 */
export function extractApprovalNoticeId(content: string): string | null {
  const trimmed = content.trim();
  if (!/^Approval needed for\b/i.test(trimmed)) return null;
  const explicit = /(?:^|[\s(])(?:herald\s+task\s+approve|\/approve)\s+([A-Za-z0-9_-]+)\b/.exec(trimmed);
  if (explicit !== null) return explicit[1]!;
  const trailing = /\(([A-Za-z0-9_-]+)\)\s*$/.exec(trimmed);
  return trailing !== null ? trailing[1]! : null;
}

// ---------------------------------------------------------------------------
// Slash command matching
// ---------------------------------------------------------------------------

/** Returns matching command + active skill catalog entries for single-line `/` prefixes, else `[]`. */
export function matchSlashCommandEntries(
  input: string,
  skills: ReadonlyArray<{ name: string; description: string; scope?: string }> = [],
  opts?: { voiceAvailable?: boolean },
): TuiCommandEntry[] {
  if (input.length === 0 || input.includes("\n") || !input.startsWith("/") || /\s/.test(input)) {
    return [];
  }
  const needle = input.toLowerCase();
  const hideVoice = opts?.voiceAvailable === false;
  const commands = TUI_COMMAND_CATALOG.filter(
    (entry) => (!hideVoice || entry.cmd !== "/voice") && entry.cmd.startsWith(needle),
  );
  const seen = new Set(commands.map((c) => c.cmd.toLowerCase()));
  const skillEntries: TuiCommandEntry[] = [];
  for (const s of skills) {
    if (!s || typeof s.name !== "string" || s.name.trim().length === 0) continue;
    const cmd = `/${s.name.trim()}`;
    const lower = cmd.toLowerCase();
    if (seen.has(lower)) continue;
    if (!lower.startsWith(needle)) continue;
    seen.add(lower);
    const desc = (s.description ?? "").replace(/^Use when\s+/i, "").trim();
    skillEntries.push({
      cmd,
      description: desc.length > 0 ? `[skill] ${desc}` : "[skill] Run skill",
      isSkill: true,
    });
  }
  skillEntries.sort((a, b) => a.cmd.localeCompare(b.cmd));
  return [...commands, ...skillEntries];
}

/** Returns matching slash command strings for single-line `/` prefixes, else `[]`. */
export function matchSlashCommands(input: string): string[] {
  return matchSlashCommandEntries(input).map((entry) => entry.cmd);
}

function longestCommonPrefix(values: string[]): string {
  if (values.length === 0) return "";
  let prefix = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    const candidate = values[i]!;
    let j = 0;
    while (j < prefix.length && j < candidate.length && prefix[j] === candidate[j]) {
      j += 1;
    }
    prefix = prefix.slice(0, j);
    if (prefix.length === 0) break;
  }
  return prefix;
}

// ---------------------------------------------------------------------------
// Pure block & dock formatters (shared with unit tests)
// ---------------------------------------------------------------------------

function padRightVisible(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - visibleWidth(text));
  return `${text}${" ".repeat(pad)}`;
}

function roundedTopBorder(title: string, boxWidth: number, theme: TuiTheme): string {
  if (boxWidth < 6) {
    if (boxWidth < 2) return truncateAnsi(theme.border("╭"), boxWidth);
    return theme.border(`╭${"─".repeat(boxWidth - 2)}╮`);
  }
  const maxTitleWidth = Math.max(0, boxWidth - 5);
  const clippedTitle = truncateAnsi(title, maxTitleWidth);
  const usedWidth = 4 + visibleWidth(clippedTitle); // "╭─ " + title + " "
  const fillCount = Math.max(0, boxWidth - 1 - usedWidth);
  return `${theme.border("╭─")} ${clippedTitle} ${theme.border(`${"─".repeat(fillCount)}╮`)}`;
}

function roundedBottomBorder(boxWidth: number, theme: TuiTheme): string {
  if (boxWidth < 2) return truncateAnsi(theme.border("╰"), boxWidth);
  return theme.border(`╰${"─".repeat(boxWidth - 2)}╯`);
}

function roundedBoxLine(content: string, boxWidth: number, theme: TuiTheme): string {
  if (boxWidth < 4) {
    return truncateAnsi(`${theme.border("│")}${content}`, boxWidth);
  }
  const innerWidth = boxWidth - 4;
  const clipped = truncateAnsi(content, innerWidth);
  const padded = padRightVisible(clipped, innerWidth);
  return `${theme.border("│")} ${padded} ${theme.border("│")}`;
}

function toolElapsedMs(tc: TuiToolCall, nowMs: number): number | null {
  if (tc.startedAtMs === undefined) return null;
  const end = tc.status === "done" ? (tc.endedAtMs ?? nowMs) : nowMs;
  return Math.max(0, end - tc.startedAtMs);
}

/**
 * Formats a user turn with a clean `› ` prompt (or compact `[telegram] ›` pill
 * for Telegram messages) in native terminal foreground with zero background fill.
 * Never emits a `You` label.
 */
function formatAttachmentChip(filePath: string, theme: TuiTheme): string {
  const safePath = sanitizeSingleLine(filePath);
  if (theme.depth === "none" || !filePath.startsWith("/")) {
    return theme.muted(`📎 ${safePath}`);
  }
  const encodedUrl = `file://${encodeURI(filePath)}`;
  return `${theme.muted("📎 ")}\x1b]8;;${encodedUrl}\x1b\\${theme.muted(safePath)}\x1b]8;;\x1b\\`;
}

export function formatUserBlock(
  item: { source: string; content: string; files?: string[] },
  cols: number,
  theme: TuiTheme = createTheme(),
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const safeSource = sanitizeSingleLine(item.source);
  const isCli = safeSource === "cli";
  const contPrefix = "  ";
  const contWidth = 2;
  const rawLines = stripTerminalEscapes(item.content).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: string[] = [];

  if (isCli) {
    const firstPrefix = `${theme.indigo("›")} `;
    const bodyWidth = Math.max(1, safeCols - 2);
    for (let r = 0; r < rawLines.length; r += 1) {
      const wrapped = wrapAnsiLine(theme.bright(rawLines[r]!), bodyWidth);
      for (let w = 0; w < wrapped.length; w += 1) {
        const prefix = r === 0 && w === 0 ? firstPrefix : contPrefix;
        out.push(truncateAnsi(`${prefix}${wrapped[w]!}`, safeCols));
      }
    }
  } else {
    const badge = `[${safeSource}]`;
    const firstPrefixPlainWidth = visibleWidth(badge) + 3; // "[source] › "
    if (safeCols < firstPrefixPlainWidth + 4) {
      out.push(truncateAnsi(theme.muted(badge), safeCols));
      const bodyWidth = Math.max(1, safeCols - 2);
      for (let r = 0; r < rawLines.length; r += 1) {
        const wrapped = wrapAnsiLine(theme.bright(rawLines[r]!), bodyWidth);
        for (let w = 0; w < wrapped.length; w += 1) {
          const prefix = r === 0 && w === 0 ? `${theme.indigo("›")} ` : contPrefix;
          out.push(truncateAnsi(`${prefix}${wrapped[w]!}`, safeCols));
        }
      }
    } else {
      const firstPrefix = `${theme.muted(badge)} ${theme.indigo("›")} `;
      const firstBodyWidth = Math.max(1, safeCols - firstPrefixPlainWidth);
      const contBodyWidth = Math.max(1, safeCols - contWidth);
      for (let r = 0; r < rawLines.length; r += 1) {
        if (r === 0) {
          const firstWrapped = wrapAnsiLine(theme.bright(rawLines[0]!), firstBodyWidth);
          out.push(truncateAnsi(`${firstPrefix}${firstWrapped[0]!}`, safeCols));
          for (let w = 1; w < firstWrapped.length; w += 1) {
            out.push(truncateAnsi(`${contPrefix}${firstWrapped[w]!}`, safeCols));
          }
        } else {
          const wrapped = wrapAnsiLine(theme.bright(rawLines[r]!), contBodyWidth);
          for (const part of wrapped) {
            out.push(truncateAnsi(`${contPrefix}${part}`, safeCols));
          }
        }
      }
    }
  }

  const fileWidth = Math.max(1, safeCols - contWidth);
  for (const file of item.files ?? []) {
    const wrapped = wrapAnsiLine(formatAttachmentChip(file, theme), fileWidth);
    for (const part of wrapped) {
      out.push(truncateAnsi(`${contPrefix}${part}`, safeCols));
    }
  }

  return out;
}

/**
 * Formats tool-call activity with per-tool elapsed durations.
 * Streaming turns show live `⠋`/`✓` rows; committed turns show a compact tree
 * when `<= 3` or `expanded`, and collapse `> 3` calls to a single `Ctrl+O` line.
 */
export function formatToolTree(
  toolCalls: TuiToolCall[],
  cols: number,
  theme: TuiTheme = createTheme(),
  opts: { expanded?: boolean; streaming?: boolean; spinnerFrame?: number; nowMs?: number } = {},
): string[] {
  if (toolCalls.length === 0) return [];
  const safeCols = Math.max(1, Math.floor(cols));
  const nowMs = opts.nowMs ?? Date.now();
  const spinner = SPINNER_FRAMES[Math.abs(opts.spinnerFrame ?? 0) % SPINNER_FRAMES.length]!;
  const expanded = opts.expanded === true;

  if (opts.streaming === true) {
    if (!expanded && toolCalls.length > 3) {
      const done = toolCalls.filter((tc) => tc.status !== "active");
      const active = toolCalls.filter((tc) => tc.status === "active");
      const lines: string[] = [];
      if (done.length > 0) {
        lines.push(
          truncateAnsi(
            `${theme.success("✓")} ${theme.muted(`${done.length} tool call${done.length === 1 ? "" : "s"} completed`)} ${theme.dim("· Ctrl+O to expand")}`,
            safeCols,
          ),
        );
      }
      for (const tc of active) {
        const elapsed = toolElapsedMs(tc, nowMs);
        const dur = elapsed !== null ? ` ${theme.dim(`(${formatDuration(elapsed)})`)}` : "";
        lines.push(truncateAnsi(`${theme.warn(spinner)} ${theme.muted(sanitizeSingleLine(tc.summary))}${dur}`, safeCols));
      }
      return lines;
    }
    return toolCalls.map((tc) => {
      const icon = tc.status === "active" ? theme.warn(spinner) : theme.success("✓");
      const elapsed = toolElapsedMs(tc, nowMs);
      const dur = elapsed !== null ? ` ${theme.dim(`(${formatDuration(elapsed)})`)}` : "";
      return truncateAnsi(`${icon} ${theme.muted(sanitizeSingleLine(tc.summary))}${dur}`, safeCols);
    });
  }

  let hasAnyDuration = false;
  let totalMs = 0;
  for (const tc of toolCalls) {
    const elapsed = toolElapsedMs(tc, nowMs);
    if (elapsed !== null) {
      hasAnyDuration = true;
      totalMs += elapsed;
    }
  }
  const totalDurPart = hasAnyDuration ? ` (${formatDuration(totalMs)})` : "";

  if (toolCalls.length > 3 && !expanded) {
    const label = `${theme.border("╰─")} ${theme.success("✓")} ${theme.muted(`${toolCalls.length} tool calls${totalDurPart}`)} ${theme.dim("· Ctrl+O to expand")}`;
    return [truncateAnsi(label, safeCols)];
  }

  if (toolCalls.length === 1) {
    const tc = toolCalls[0]!;
    const icon = tc.status === "active" ? theme.warn(spinner) : theme.success("✓");
    const elapsed = toolElapsedMs(tc, nowMs);
    const dur = elapsed !== null ? ` ${theme.dim(formatDuration(elapsed))}` : "";
    return [truncateAnsi(`${theme.border("╰─")} ${icon} ${theme.muted(sanitizeSingleLine(tc.summary))}${dur}`, safeCols)];
  }

  const lines: string[] = [];
  for (const tc of toolCalls) {
    const icon = tc.status === "active" ? theme.warn(spinner) : theme.success("✓");
    const elapsed = toolElapsedMs(tc, nowMs);
    const dur = elapsed !== null ? ` ${theme.dim(formatDuration(elapsed))}` : "";
    lines.push(truncateAnsi(`${theme.border("├─")} ${icon} ${theme.muted(sanitizeSingleLine(tc.summary))}${dur}`, safeCols));
  }
  const noun = toolCalls.length === 1 ? "tool call" : "tool calls";
  lines.push(
    truncateAnsi(
      `${theme.border("╰─")} ${theme.muted(`${toolCalls.length} ${noun}${totalDurPart}`)} ${theme.dim("· Ctrl+O toggle")}`,
      safeCols,
    ),
  );
  return lines;
}

/**
 * Formats an assistant turn with a sky `● ` lead-in, 2-space body indent,
 * rendered Markdown (including pipe tables), tool tree, and attachment lines.
 * Never emits a `Herald` label.
 */
export function formatAssistantBlock(
  item: { content: string; streaming?: boolean; toolCalls?: TuiToolCall[]; files?: string[] },
  cols: number,
  theme: TuiTheme = createTheme(),
  opts: { expanded?: boolean; spinnerFrame?: number; nowMs?: number } = {},
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const out: string[] = [];

  if (item.toolCalls !== undefined && item.toolCalls.length > 0) {
    out.push(
      ...formatToolTree(item.toolCalls, safeCols, theme, {
        expanded: opts.expanded,
        streaming: item.streaming,
        spinnerFrame: opts.spinnerFrame,
        nowMs: opts.nowMs,
      }),
    );
  }

  const bodyWidth = Math.max(1, safeCols - 2);
  const safeContent = stripTerminalEscapes(item.content);
  const mdLines = safeContent.length > 0 ? renderMarkdownLines(safeContent, bodyWidth, theme) : [];
  let emittedLead = false;

  for (const line of mdLines) {
    if (!emittedLead && line.length > 0) {
      out.push(`${theme.sky("●")} ${line}`);
      emittedLead = true;
    } else if (!emittedLead) {
      out.push("");
    } else {
      out.push(line.length > 0 ? `  ${line}` : "");
    }
  }

  for (const file of item.files ?? []) {
    const fileLine = formatAttachmentChip(file, theme);
    if (!emittedLead) {
      out.push(truncateAnsi(`${theme.sky("●")} ${fileLine}`, safeCols));
      emittedLead = true;
    } else {
      out.push(truncateAnsi(`  ${fileLine}`, safeCols));
    }
  }

  return out;
}

/**
 * Returns a warning notice when the running daemon reports a different version
 * than the CLI binary (e.g. after `brew upgrade herald` without restarting the service).
 */
export function formatVersionMismatchNotice(
  daemonVersion: string | undefined,
  cliVersion: string,
): string | null {
  const dv = daemonVersion?.trim() ?? "";
  const cv = cliVersion.trim();
  if (dv.length === 0 || cv.length === 0 || dv === cv) return null;
  return `⏸ Daemon is running v${dv}, while CLI is v${cv} · run: herald service install`;
}

/**
 * Formats system/Kanban notices and errors as compact inline strips without a
 * `System:` header prefix.
 */
export function formatNoticeBlock(
  content: string,
  cols: number,
  theme: TuiTheme = createTheme(),
  kind: "system" | "error" = "system",
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const rawLines = stripTerminalEscapes(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: string[] = [];

  if (kind === "error") {
    const bodyWidth = Math.max(1, safeCols - 2);
    for (let r = 0; r < rawLines.length; r += 1) {
      const wrapped = wrapAnsiLine(theme.error(rawLines[r]!), bodyWidth);
      for (let w = 0; w < wrapped.length; w += 1) {
        const prefix = r === 0 && w === 0 ? `${theme.error("✕")} ` : "  ";
        out.push(`${prefix}${wrapped[w]!}`);
      }
    }
    return out;
  }

  const first = rawLines[0] ?? "";
  const trimmedFirst = first.trimStart();
  let icon: string | null = null;
  let bodyFirst = first;

  if (trimmedFirst.startsWith("▶ ")) {
    icon = theme.sky("▶");
    bodyFirst = trimmedFirst.slice(2);
  } else if (trimmedFirst.startsWith("✓ ") || trimmedFirst.startsWith("✅ ")) {
    icon = theme.success("✓");
    bodyFirst = trimmedFirst.replace(/^(?:✓|✅)\s+/, "");
  } else if (trimmedFirst.startsWith("✕ ") || trimmedFirst.startsWith("❌ ")) {
    icon = theme.error("✕");
    bodyFirst = trimmedFirst.replace(/^(?:✕|❌)\s+/, "");
  } else if (trimmedFirst.startsWith("⏸ ")) {
    icon = theme.warn("⏸");
    bodyFirst = trimmedFirst.slice(2);
  } else if (trimmedFirst.startsWith("⏱ ")) {
    icon = theme.warn("⏱");
    bodyFirst = trimmedFirst.slice(2);
  } else if (trimmedFirst.startsWith("⚠ ") || trimmedFirst.startsWith("⚠️ ")) {
    icon = theme.warn("⚠");
    bodyFirst = trimmedFirst.replace(/^⚠️?\s+/, "");
  } else if (trimmedFirst.startsWith("🏁 ")) {
    icon = theme.sky("🏁");
    bodyFirst = trimmedFirst.slice(2).trimStart();
  } else if (trimmedFirst.startsWith("Task ")) {
    if (/\b(done|completed|passed)\b/i.test(trimmedFirst)) icon = theme.success("✓");
    else if (/\b(failed|cancelled|canceled|error)\b/i.test(trimmedFirst)) icon = theme.error("✕");
    else if (/\b(blocked|waiting_approval|approval)\b/i.test(trimmedFirst)) icon = theme.warn("⏸");
    else icon = theme.sky("▶");
  } else if (trimmedFirst.startsWith("Quota exhausted")) {
    icon = theme.warn("⏸");
  } else if (trimmedFirst.startsWith("Turn failed")) {
    icon = theme.error("✕");
  } else if (trimmedFirst.startsWith("Recovered ")) {
    icon = theme.sky("▶");
  }

  if (icon !== null) {
    const bodyWidth = Math.max(1, safeCols - 2);
    const firstWrapped = wrapAnsiLine(theme.muted(bodyFirst), bodyWidth);
    for (let w = 0; w < firstWrapped.length; w += 1) {
      out.push(`${w === 0 ? `${icon} ` : "  "}${firstWrapped[w]!}`);
    }
    for (let r = 1; r < rawLines.length; r += 1) {
      const wrapped = wrapAnsiLine(theme.muted(rawLines[r]!), bodyWidth);
      for (const part of wrapped) out.push(`  ${part}`);
    }
    return out;
  }

  for (const rawLine of rawLines) {
    out.push(...wrapAnsiLine(theme.muted(rawLine), safeCols));
  }
  return out;
}

/**
 * Renders an interactive rounded bordered approval card with a 2-row (`Approve once` / `Deny`),
 * 3-row (`sessionOnly` rule: `Approve once` / `Approve for this task` or `Allow for session` / `Deny`),
 * or 4-row scoped selector when a safe `suggestedRule` is attached.
 * Surfaces `supervisorReason` prominently at the top before the raw tool preview.
 * Returns `[]` when no approvals are pending.
 */
export function renderApprovalCard(
  approvals: TuiApprovalRecord[],
  cols: number,
  theme: TuiTheme = createTheme(),
  selectedIndex = 0,
): string[] {
  if (approvals.length === 0) return [];
  const safeCols = Math.max(1, Math.floor(cols));
  const newest = approvals[0]!;
  const safeId = sanitizeSingleLine(newest.id);
  const safeTaskId = sanitizeSingleLine(newest.taskId);
  const isTask = safeTaskId.length > 0;
  const scope = isTask ? `task ${safeTaskId}` : "hub turn";
  const extra = approvals.length > 1 ? ` (+${approvals.length - 1} more)` : "";
  const headerTitle = `${theme.warn("⚠")} ${theme.bold(theme.warn("Approval needed"))} ${theme.dim("·")} ${theme.text(scope)}${extra.length > 0 ? theme.muted(extra) : ""}`;
  const out: string[] = [roundedTopBorder(headerTitle, safeCols, theme)];

  if (safeCols >= 4) {
    const innerWidth = safeCols - 4;
    const safeSupervisor =
      typeof newest.supervisorReason === "string"
        ? stripTerminalEscapes(newest.supervisorReason).replace(/\s+/g, " ").trim()
        : "";
    if (safeSupervisor.length > 0) {
      const supLine = `${theme.bold(theme.sky("Supervisor:"))} ${theme.bright(safeSupervisor)}`;
      for (const line of wrapAnsiLine(supLine, innerWidth).slice(0, 3)) {
        out.push(roundedBoxLine(line, safeCols, theme));
      }
    }
    if (typeof newest.reason === "string" && newest.reason.trim().length > 0) {
      let safeReason = stripTerminalEscapes(newest.reason).replace(/\s+/g, " ").trim();
      if (safeSupervisor.length > 0) {
        const dupPrefix = `Escalated by hub (${safeSupervisor})`;
        if (safeReason === dupPrefix) safeReason = "";
        else if (safeReason.startsWith(`${dupPrefix} · `)) {
          safeReason = safeReason.slice(dupPrefix.length + 3).trim();
        }
      }
      if (safeReason.length > 0) {
        const reasonLine = `${theme.muted("Reason:")} ${theme.warn(safeReason)}`;
        for (const line of wrapAnsiLine(reasonLine, innerWidth).slice(0, 2)) {
          out.push(roundedBoxLine(line, safeCols, theme));
        }
      }
    }
    const smartPreview = formatSmartCommandPreview(newest.preview);
    const preview = stripTerminalEscapes(smartPreview).replace(/\s+/g, " ").trim();
    const previewText = preview.length > 0 ? `${theme.muted(safeId)} ${theme.dim("·")} ${theme.text(preview)}` : theme.muted(safeId);
    const wrappedPreview = wrapAnsiLine(previewText, innerWidth).slice(0, 3);
    for (const line of wrappedPreview) {
      out.push(roundedBoxLine(line, safeCols, theme));
    }

    const rule = newest.suggestedRule ?? null;
    if (rule !== null) {
      const safeRule = stripTerminalEscapes(formatPermissionRuleLabel(rule)).replace(/\s+/g, " ").trim();
      const ruleLine = `${theme.muted("Rule:")} ${theme.sky(safeRule)}`;
      for (const line of wrapAnsiLine(ruleLine, innerWidth).slice(0, 2)) {
        out.push(roundedBoxLine(line, safeCols, theme));
      }
      const canAlways = rule.sessionOnly !== true;
      const rows: Array<{ label: string; style: (s: string) => string }> = canAlways
        ? isTask
          ? [
              { label: "1. Approve once          (Enter / y)", style: (s) => theme.bold(theme.success(s)) },
              { label: "2. Approve for this task (s)", style: (s) => theme.bold(theme.sky(s)) },
              { label: "3. Always allow          (a)", style: (s) => theme.bold(theme.warn(s)) },
              { label: "4. Deny                  (n / Esc)", style: (s) => theme.bold(theme.error(s)) },
            ]
          : [
              { label: "1. Approve once      (Enter / y)", style: (s) => theme.bold(theme.success(s)) },
              { label: "2. Allow for session (s)", style: (s) => theme.bold(theme.sky(s)) },
              { label: "3. Always allow      (a)", style: (s) => theme.bold(theme.warn(s)) },
              { label: "4. Deny              (n / Esc)", style: (s) => theme.bold(theme.error(s)) },
            ]
        : isTask
          ? [
              { label: "1. Approve once          (Enter / y)", style: (s) => theme.bold(theme.success(s)) },
              { label: "2. Approve for this task (s)", style: (s) => theme.bold(theme.sky(s)) },
              { label: "3. Deny                  (n / Esc)", style: (s) => theme.bold(theme.error(s)) },
            ]
          : [
              { label: "1. Approve once      (Enter / y)", style: (s) => theme.bold(theme.success(s)) },
              { label: "2. Allow for session (s)", style: (s) => theme.bold(theme.sky(s)) },
              { label: "3. Deny              (n / Esc)", style: (s) => theme.bold(theme.error(s)) },
            ];
      const sel = Math.max(0, Math.min(rows.length - 1, selectedIndex));
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const line =
          sel === i
            ? `${theme.sky("❯")} ${row.style(row.label)}`
            : `  ${theme.muted(row.label)}`;
        out.push(roundedBoxLine(line, safeCols, theme));
      }
    } else {
      const sel = selectedIndex === 1 ? 1 : 0;
      const row0 =
        sel === 0
          ? `${theme.sky("❯")} ${theme.bold(theme.success("1. Approve once   (Enter / y)"))}`
          : `  ${theme.muted("1. Approve once   (Enter / y)")}`;
      const row1 =
        sel === 1
          ? `${theme.sky("❯")} ${theme.bold(theme.error("2. Deny           (n / Esc)"))}`
          : `  ${theme.muted("2. Deny           (n / Esc)")}`;
      out.push(roundedBoxLine(row0, safeCols, theme));
      out.push(roundedBoxLine(row1, safeCols, theme));
    }
  }

  out.push(roundedBottomBorder(safeCols, theme));
  return out;
}

function visibleSlashWindow(
  matches: TuiCommandEntry[],
  selectedIndex: number,
  maxRows: number,
): { slice: TuiCommandEntry[]; startOffset: number; clampedSelected: number } {
  const safeMax = Math.max(1, maxRows);
  const clampedSelected =
    matches.length === 0 ? 0 : ((selectedIndex % matches.length) + matches.length) % matches.length;
  if (matches.length <= safeMax) {
    return { slice: matches, startOffset: 0, clampedSelected };
  }
  let startOffset = Math.max(0, clampedSelected - safeMax + 1);
  if (startOffset + safeMax > matches.length) {
    startOffset = matches.length - safeMax;
  }
  return { slice: matches.slice(startOffset, startOffset + safeMax), startOffset, clampedSelected };
}

function buildFooterLine(
  state: TuiState,
  cols: number,
  theme: TuiTheme,
  nowMs: number,
  approvalActive: boolean,
): string {
  const spinner = SPINNER_FRAMES[Math.abs(state.spinnerFrame) % SPINNER_FRAMES.length]!;
  const parts: string[] = [];

  const profile = sanitizeSingleLine(state.profile);
  if (state.connected) {
    parts.push(`${theme.success("●")} ${theme.muted(profile)}`);
  } else if (state.reconnecting) {
    parts.push(theme.muted(profile));
    parts.push(theme.warn("○ reconnecting"));
  } else {
    parts.push(theme.muted(profile));
    parts.push(theme.error("○ disconnected"));
  }

  if (state.telegramEnabled) {
    parts.push(theme.success("TG"));
  }

  const activeCount = state.counts.in_progress ?? 0;
  const readyCount = state.counts.ready ?? 0;
  if (activeCount > 0) parts.push(theme.muted(`${activeCount} active`));
  if (readyCount > 0) parts.push(theme.muted(`${readyCount} ready`));

  if (state.busy) {
    const safeTool = state.activeTool !== null ? sanitizeSingleLine(state.activeTool) : "";
    const elapsedPart =
      state.activeToolStartedAtMs !== null && state.activeToolStartedAtMs !== undefined
        ? ` ${formatDuration(Math.max(0, nowMs - state.activeToolStartedAtMs))}`
        : "";
    const label =
      safeTool.length > 0
        ? truncateAnsi(`${safeTool}${elapsedPart}`, Math.max(10, Math.floor(cols / 3)))
        : "thinking…";
    parts.push(`${theme.warn(spinner)} ${theme.text(label)}`);
  } else if (state.localActivity !== null && state.localActivity !== undefined && state.localActivity.length > 0) {
    const elapsedPart =
      state.localActivityStartedAtMs !== null && state.localActivityStartedAtMs !== undefined
        ? ` ${formatDuration(Math.max(0, nowMs - state.localActivityStartedAtMs))}`
        : "";
    const label = truncateAnsi(
      `${sanitizeSingleLine(state.localActivity)}${elapsedPart}`,
      Math.max(12, Math.floor(cols / 2)),
    );
    parts.push(`${theme.sky(spinner)} ${theme.text(label)}`);
  } else if (state.activeTasks && state.activeTasks.length > 0) {
    const task = state.activeTasks[0]!;
    const elapsed =
      task.startedAt !== null
        ? ` ${formatDuration(Math.max(0, nowMs - task.startedAt * 1000))}`
        : "";
    const labelParts: string[] = [];
    if (task.phase || task.lastTool) {
      labelParts.push(sanitizeSingleLine(task.id));
      if (task.phase) labelParts.push(sanitizeSingleLine(task.phase));
      if (task.lastTool) labelParts.push(truncateAnsi(sanitizeSingleLine(task.lastTool), 22));
    } else {
      labelParts.push(sanitizeSingleLine(task.title));
    }
    const maxLabelWidth = Math.max(24, Math.floor(cols / 2));
    parts.push(`${theme.sky("▶")} ${theme.muted(truncateAnsi(`${labelParts.join(" · ")}${elapsed}`, maxLabelWidth))}`);
  }

  if (state.queuedCount > 0) parts.push(theme.warn(`q:${state.queuedCount}`));
  if (state.attachments.length > 0) parts.push(theme.sky(`📎${state.attachments.length}`));

  const left = parts.join(` ${theme.dim("·")} `);
  const activeRule = approvalActive ? (state.pendingApprovals[0]?.suggestedRule ?? null) : null;
  const hasScopedApproval = activeRule !== null;
  const hasAlwaysApproval = hasScopedApproval && activeRule.sessionOnly !== true;
  const formatRecElapsed = (startedAtMs: number): string => {
    const sec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  };
  const hints = state.picker != null
    ? "↑/↓ select · Enter apply · Esc cancel"
    : state.recordingVoice != null
      ? `● Recording ${formatRecElapsed(state.recordingVoice.startedAtMs)} · Ctrl+R / Enter to stop · Esc cancel`
      : state.escClearArmed === true
        ? "Press Esc again to clear input"
        : approvalActive
          ? hasAlwaysApproval
            ? "↑/↓ select · Enter confirm · y/s/a/n"
            : hasScopedApproval
              ? "↑/↓ select · Enter confirm · y/s/n"
              : "↑/↓ select · Enter confirm · y/n"
          : state.voiceAvailable === true
            ? "Ctrl+R voice · /help"
            : "/help";
  const leftWidth = visibleWidth(left);
  const hintsWidth = visibleWidth(hints);
  if (cols >= leftWidth + hintsWidth + 3) {
    const styledHints =
      state.recordingVoice != null || state.escClearArmed === true ? theme.warn(hints) : theme.dim(hints);
    return `${left}${" ".repeat(cols - leftWidth - hintsWidth)}${styledHints}`;
  }
  return truncateAnsi(left, cols);
}

export interface DockRenderOptions {
  slashSelectedIndex?: number;
  slashDismissed?: boolean;
  approvalSelectedIndex?: number;
  expandedTools?: boolean;
  nowMs?: number;
}

export interface DockRenderResult {
  lines: string[];
  /** 0-based visual row inside `lines` where the terminal cursor belongs. */
  cursorRow: number;
  /** 1-based terminal column for CSI `<col>G`. */
  cursorCol: number;
}

/**
 * Builds the live bottom dock (clamped active streaming reply → interactive
 * approval card → interactive `/` slash palette → rounded multi-line composer
 * frame → live telemetry footer). Never exceeds `rows`.
 */
export function buildDockRows(
  state: TuiState,
  editor: MultiLineEditor,
  cols: number,
  rows: number,
  theme: TuiTheme = createTheme(),
  opts: DockRenderOptions = {},
): DockRenderResult {
  const safeCols = Math.max(1, Math.floor(cols));
  const safeRows = Math.max(1, Math.floor(rows));
  const nowMs = opts.nowMs ?? Date.now();
  const maxDockRows = safeRows <= 6 ? safeRows : safeRows - 2;
  const framedComposer = safeCols >= 8 && maxDockRows >= 3;
  const inputPrefixWidth = framedComposer ? 4 : Math.min(2, safeCols - 1); // "│ › " or "› "
  const editorTextWidth = Math.max(1, framedComposer ? safeCols - 6 : safeCols - inputPrefixWidth);

  const showFooter = maxDockRows >= (framedComposer ? 4 : 2);
  const chromeBudget = framedComposer ? 2 : 0; // composer top + bottom border
  const footerBudget = showFooter ? 1 : 0;

  const maxEditorCap = Math.min(
    MAX_EDITOR_ROWS,
    Math.max(1, maxDockRows - chromeBudget - footerBudget),
  );
  const measured = editor.renderViewport(editorTextWidth, maxEditorCap);
  const editorRowCount = Math.max(1, Math.min(maxEditorCap, measured.totalWrappedRows));
  const viewport = editor.renderViewport(editorTextWidth, editorRowCount);

  let remaining = Math.max(0, maxDockRows - chromeBudget - footerBudget - editorRowCount);

  // Interactive `/` slash command palette (up to 6 entries)
  const slashMatches =
    opts.slashDismissed === true
      ? []
      : matchSlashCommandEntries(editor.value, state.skills ?? [], {
          voiceAvailable: state.voiceAvailable,
        });
  const slashLines: string[] = [];
  if (slashMatches.length > 0 && remaining >= 1) {
    const pickerMax = Math.min(MAX_SLASH_PICKER_ROWS, remaining);
    const { slice, startOffset, clampedSelected } = visibleSlashWindow(
      slashMatches,
      opts.slashSelectedIndex ?? 0,
      pickerMax,
    );
    const cmdColWidth = Math.max(10, ...slice.map((entry) => entry.cmd.length));
    for (let i = 0; i < slice.length; i += 1) {
      const entry = slice[i]!;
      const isSelected = startOffset + i === clampedSelected;
      const paddedCmd = entry.cmd.padEnd(cmdColWidth, " ");
      const marker = isSelected ? theme.sky("❯") : " ";
      const cmdStyled = isSelected ? theme.bold(theme.bright(paddedCmd)) : theme.text(paddedCmd);
      const line = `${marker} ${cmdStyled}  ${theme.muted(entry.description)}`;
      slashLines.push(truncateAnsi(line, safeCols));
    }
    remaining -= slashLines.length;
  }

  // Interactive picker card (/model or /permissions)
  let pickerLines: string[] = [];
  if (state.picker != null && remaining >= 3) {
    const fullPicker = renderPickerCard(state.picker, safeCols, theme);
    if (fullPicker.length <= remaining) {
      pickerLines = fullPicker;
      remaining -= pickerLines.length;
    } else {
      pickerLines = fullPicker.slice(0, remaining);
      remaining = 0;
    }
  }

  // Interactive bordered approval card
  let approvalLines: string[] = [];
  if (pickerLines.length === 0 && state.pendingApprovals.length > 0 && remaining >= 1) {
    const fullCard = renderApprovalCard(
      state.pendingApprovals,
      safeCols,
      theme,
      opts.approvalSelectedIndex ?? 0,
    );
    if (fullCard.length <= remaining) {
      approvalLines = fullCard;
      remaining -= approvalLines.length;
    } else if (remaining >= 1) {
      const newest = state.pendingApprovals[0]!;
      approvalLines = [
        truncateAnsi(`${theme.warn("⚠")} ${theme.bold(theme.warn(sanitizeSingleLine(newest.id)))} ${theme.muted("· 1 Approve / 2 Deny / y / n")}`, safeCols),
      ];
      remaining -= approvalLines.length;
    }
  }

  // Reserve a row for the queued notice before sizing streaming output.
  const queuedLine =
    state.busy && state.queuedCount > 0 && remaining >= 1
      ? truncateAnsi(
          theme.muted(`⏳ queued (#${state.queuedCount} behind active turn · /stop to cancel)`),
          safeCols,
        )
      : null;
  if (queuedLine !== null) {
    remaining -= 1;
  }

  // Active streaming reply (clamped so dock never overflows viewport height)
  const streamingLines: string[] = [];
  if (state.streamingItem != null && remaining >= 1) {
    const rendered = formatAssistantBlock(state.streamingItem, safeCols, theme, {
      expanded: opts.expandedTools ?? state.expandedTools,
      spinnerFrame: state.spinnerFrame,
      nowMs,
    }).map((line) => truncateAnsi(line, safeCols));
    if (rendered.length <= remaining) {
      streamingLines.push(...rendered);
    } else if (remaining >= 2) {
      streamingLines.push(truncateAnsi(theme.dim("… streaming (earlier lines commit on finish)"), safeCols));
      streamingLines.push(...rendered.slice(rendered.length - (remaining - 1)));
    } else {
      streamingLines.push(rendered[rendered.length - 1]!);
    }
    remaining = Math.max(0, remaining - streamingLines.length);
  }

  const lines: string[] = [...streamingLines];
  if (queuedLine !== null) {
    lines.push(queuedLine);
  }
  lines.push(...pickerLines, ...approvalLines, ...slashLines);
  const composerFirstInputRow = lines.length + (framedComposer ? 1 : 0);

  if (framedComposer) {
    let badge = "";
    if (state.attachments.length > 0) {
      const chips = state.attachments
        .slice(0, 2)
        .map((att) => `${sanitizeSingleLine(att.name)} (${formatBytes(att.bytes)})`)
        .join(", ");
      const extra = state.attachments.length > 2 ? ` +${state.attachments.length - 2}` : "";
      const rawBadge = `📎 ${chips}${extra} · Esc clear`;
      const maxBadgeCols = Math.max(8, safeCols - 8);
      badge = theme.sky(truncateAnsi(rawBadge, maxBadgeCols));
    }
    if (badge.length > 0 && safeCols >= 12) {
      const titleWidth = visibleWidth(badge);
      const fillCount = Math.max(0, safeCols - 5 - titleWidth);
      lines.push(`${theme.border("╭─")} ${badge} ${theme.border(`${"─".repeat(fillCount)}╮`)}`);
    } else {
      lines.push(theme.border(`╭${"─".repeat(safeCols - 2)}╮`));
    }
    const innerWidth = safeCols - 4;
    for (let i = 0; i < editorRowCount; i += 1) {
      const prompt = i === 0 ? `${theme.indigo("›")} ` : "  ";
      const rowText = stripTerminalEscapes(viewport.rows[i] ?? "");
      const content = truncateAnsi(`${prompt}${rowText}`, innerWidth);
      const padded = padRightVisible(content, innerWidth);
      lines.push(`${theme.border("│")} ${padded} ${theme.border("│")}`);
    }
    lines.push(theme.border(`╰${"─".repeat(safeCols - 2)}╯`));
  } else {
    for (let i = 0; i < editorRowCount; i += 1) {
      const prompt = i === 0 ? `${theme.indigo("›")} ` : "  ";
      const rowText = stripTerminalEscapes(viewport.rows[i] ?? "");
      lines.push(truncateAnsi(`${prompt}${rowText}`, safeCols));
    }
  }

  if (showFooter) {
    const approvalActive =
      state.pendingApprovals.length > 0 && editor.value.length === 0 && slashLines.length === 0;
    lines.push(buildFooterLine(state, safeCols, theme, nowMs, approvalActive));
  }

  const cursorRow = Math.max(0, Math.min(lines.length - 1, composerFirstInputRow + viewport.cursorRow));
  const cursorCol = Math.max(1, Math.min(safeCols, inputPrefixWidth + viewport.cursorCol + 1));
  return { lines, cursorRow, cursorCol };
}

// ---------------------------------------------------------------------------
// Interactive driver
// ---------------------------------------------------------------------------

interface StatusResponse {
  profile?: unknown;
  version?: unknown;
  executionMode?: unknown;
  maxInProgress?: unknown;
  quotaFloorPct?: unknown;
  updateAvailable?: unknown;
  models?: unknown;
  telegramEnabled?: unknown;
  projects?: unknown;
  skillsCount?: unknown;
  skills?: unknown;
  mcpCount?: unknown;
  counts?: unknown;
  activeTasks?: unknown;
  hubSession?: unknown;
  pendingApprovals?: unknown;
}

interface HistoryMessage {
  id?: number;
  taskId?: string | null;
  role: string;
  source: string;
  content: string;
}

function sortApprovalsNewestFirst(records: TuiApprovalRecord[]): TuiApprovalRecord[] {
  return [...records].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

function mapPendingToRecord(approval: {
  approvalId: string;
  taskId: string | null;
  preview: string;
  title: string;
  createdAt: number;
  reason?: string;
  supervisorReason?: string;
  suggestedRule?: PermissionRuleSpec | null;
}): TuiApprovalRecord {
  return {
    id: approval.approvalId,
    taskId: approval.taskId ?? "",
    acpSessionId: null,
    toolCallId: null,
    preview: approval.preview || approval.title,
    status: "pending",
    resolvedBy: null,
    createdAt: approval.createdAt,
    resolvedAt: null,
    ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
    ...(approval.supervisorReason !== undefined ? { supervisorReason: approval.supervisorReason } : {}),
    ...(approval.suggestedRule !== undefined ? { suggestedRule: approval.suggestedRule } : {}),
  };
}

function formatHistoryDivider(cols: number, theme: TuiTheme): string {
  const label = "─── recent history ───";
  if (cols >= visibleWidth(label)) return theme.dim(label);
  return truncateAnsi(theme.dim("─".repeat(Math.max(1, cols))), cols);
}

/**
 * Computes the terminal window/tab title reflecting whether Herald is waiting
 * on a human approval, has blocked tasks, is busy, or is idle.
 */
export function formatTerminalTabTitle(
  state: Pick<TuiState, "profile" | "pendingApprovals" | "counts" | "activeTasks">,
  activeTurn: boolean,
): string {
  const profile = sanitizeSingleLine(state.profile || "herald").replace(/[\x00-\x1f\x7f]/g, "");
  if (state.pendingApprovals.length > 0) {
    return `⚠ (${state.pendingApprovals.length}) herald · ${profile}`;
  }
  const blocked = state.counts?.blocked ?? 0;
  if (blocked > 0) {
    return `⏸ (${blocked}) herald · ${profile}`;
  }
  if (activeTurn || (state.activeTasks?.length ?? 0) > 0) {
    return `▶ herald · ${profile}`;
  }
  return `herald · ${profile}`;
}

/**
 * Runs the inline scrollback Terminal TUI against the authenticated loopback
 * daemon WS/HTTP API. Enables bracketed paste, Kitty keyboard protocol, and
 * xterm modifyOtherKeys; never enters alt-screen or enables mouse tracking;
 * always restores terminal state on exit, signal, or connection failure.
 */
export async function runTuiChat(opts: CliChatOptions): Promise<number> {
  const host = opts.host ?? "127.0.0.1";
  const input = (opts.input ?? process.stdin) as NodeJS.ReadStream & {
    setRawMode?: (mode: boolean) => unknown;
    resume?: () => unknown;
    pause?: () => unknown;
    unref?: () => unknown;
    isRaw?: boolean;
  };
  const output = (opts.output ?? process.stdout) as NodeJS.WriteStream;
  const authHeaders = { authorization: `Bearer ${opts.token}` };
  const baseDelayMs = opts.reconnectBaseDelayMs ?? 500;
  const maxReconnectAttempts = opts.maxReconnectAttempts ?? 20;
  const theme = createTheme(detectColorDepth());
  const imageProtocol = detectImageProtocol(process.env, Boolean(output.isTTY));

  const editor = new MultiLineEditor();
  const state: TuiState = {
    profile: opts.profile ?? "default",
    version: CLI_VERSION,
    executionMode: "gated",
    maxInProgress: 1,
    quotaFloorPct: 0,
    models: { hub: "", worker: "", judge: "" },
    skillsCount: 0,
    skills: [],
    mcpCount: 0,
    projects: [],
    activeTasks: [],
    connected: false,
    reconnecting: false,
    reconnectDelayMs: null,
    telegramEnabled: false,
    counts: {},
    items: [],
    pendingApprovals: [],
    busy: false,
    activeTool: null,
    activeToolStartedAtMs: null,
    localActivity: null,
    localActivityStartedAtMs: null,
    spinnerFrame: 0,
    queuedCount: 0,
    attachments: [],
    scrollOffset: 0,
    expandedTools: false,
    streamingItem: null,
    picker: null,
  };

  let exitCode = CHAT_EXIT_OK;
  let terminalEntered = false;
  let rawModeEnabled = false;
  let cleanedUp = false;
  const shutdownAbort = new AbortController();
  let finishedOnce = false;
  let intentionalClose = false;
  let firstConnectFailedMessage: string | null = null;

  let dockCursorRow = 0;
  let lastTerminalTitle: string | null = null;
  const alertedApprovalIds = new Set<string>();
  let lastBlockedCount = 0;
  let bannerCommitted = false;
  let versionMismatchWarned = false;
  let historyCommitted = false;
  let historyFetched = false;
  let liveItemsCommitted = false;
  const startupEventBuffer: HubEvent[] = [];
  let startupTimer: ReturnType<typeof setTimeout> | null = null;

  const approvalGraceMs = Math.max(0, opts.approvalGraceMs ?? DEFAULT_APPROVAL_GRACE_MS);
  let slashSelectedIndex = 0;
  let slashDismissed = false;
  let approvalSelectedIndex = 0;
  let lastActiveApprovalId: string | null = null;
  let activeApprovalAppearedAt = 0;
  let activeApprovalRenderedId: string | null = null;
  const recentlyResolvedApprovalIds = new Set<string>();
  const recordResolvedApproval = (approvalId: string): void => {
    if (!approvalId) return;
    if (recentlyResolvedApprovalIds.has(approvalId)) {
      recentlyResolvedApprovalIds.delete(approvalId);
    }
    recentlyResolvedApprovalIds.add(approvalId);
    while (recentlyResolvedApprovalIds.size > MAX_RESOLVED_APPROVAL_IDS) {
      const oldest = recentlyResolvedApprovalIds.values().next().value;
      if (oldest === undefined) break;
      recentlyResolvedApprovalIds.delete(oldest);
    }
  };
  const isStaleApprovalNotice = (content: string, requireCurrentlyPending = false): boolean => {
    const approvalId = extractApprovalNoticeId(content);
    if (approvalId === null) return false;
    if (recentlyResolvedApprovalIds.has(approvalId)) return true;
    if (requireCurrentlyPending && !state.pendingApprovals.some((a) => a.id === approvalId)) {
      return true;
    }
    return false;
  };
  const isApprovalInGraceWindow = (approvalId: string): boolean => {
    if (approvalGraceMs <= 0) return false;
    if (activeApprovalRenderedId !== approvalId) return true;
    return Date.now() - activeApprovalAppearedAt < approvalGraceMs;
  };
  const ESC_CLEAR_WINDOW_MS = 1000;
  let lastEscAt = 0;
  let escClearTimer: ReturnType<typeof setTimeout> | null = null;
  const disarmEscClear = (): void => {
    if (escClearTimer !== null) {
      clearTimeout(escClearTimer);
      escClearTimer = null;
    }
    lastEscAt = 0;
    state.escClearArmed = false;
  };

  const voiceRecorderCfg = opts.voiceRecordCommand
    ? { recordCommand: opts.voiceRecordCommand }
    : undefined;
  let voiceAbort: AbortController | null = null;
  let voiceCancelled = false;
  let voiceTickTimer: ReturnType<typeof setInterval> | null = null;
  const stopVoiceTick = (): void => {
    if (voiceTickTimer !== null) {
      clearInterval(voiceTickTimer);
      voiceTickTimer = null;
    }
  };
  const fetchVoiceStatus = async (): Promise<boolean> => {
    try {
      const vres = await fetch(`http://${host}:${opts.port}/api/voice/status`, {
        headers: authHeaders,
        signal: shutdownAbort.signal,
      });
      if (!vres.ok || cleanedUp) return false;
      const vbody = (await vres.json()) as { available?: unknown };
      if (cleanedUp) return false;
      const available =
        vbody.available === true &&
        (Boolean(opts.recordVoice) || detectTuiRecorder(voiceRecorderCfg) !== null);
      if (state.voiceAvailable !== available) {
        state.voiceAvailable = available;
        scheduleRender();
      }
      return available;
    } catch {
      return false;
    }
  };
  const defaultRecordVoice = async (recOpts: {
    signal: AbortSignal;
  }): Promise<
    | { ok: true; audioBytes: Uint8Array; mimeType: string; fileName: string }
    | { ok: false; error: string }
  > => {
    const spec = detectTuiRecorder(voiceRecorderCfg);
    if (!spec) {
      return {
        ok: false,
        error: "No local microphone recorder found (install `sox` or `ffmpeg`, or set `voice.recordCommand`).",
      };
    }
    const outFile = path.join(os.tmpdir(), `herald-tui-voice-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.wav`);
    const argv = buildRecorderArgs(spec, outFile);
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "ignore", "ignore"] });
        const onAbort = (): void => {
          try {
            child.kill("SIGINT");
          } catch {
            // Already exited.
          }
        };
        recOpts.signal.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          recOpts.signal.removeEventListener("abort", onAbort);
          reject(err);
        });
        child.on("close", () => {
          recOpts.signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      if (!existsSync(outFile)) {
        return { ok: false, error: "Recording produced no audio file." };
      }
      const bytes = readFileSync(outFile);
      if (bytes.byteLength === 0) {
        return { ok: false, error: "Recording was empty." };
      }
      return { ok: true, audioBytes: new Uint8Array(bytes), mimeType: "audio/wav", fileName: "voice.wav" };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      try {
        rmSync(outFile, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  };
  const toggleVoiceRecording = (cancelOnly = false): void => {
    if (voiceAbort !== null) {
      const active = voiceAbort;
      voiceCancelled = cancelOnly;
      if (cancelOnly) {
        voiceAbort = null;
        stopVoiceTick();
        state.recordingVoice = null;
        active.abort();
        commitLines(formatNoticeBlock("voice recording cancelled", getSize().cols, theme, "system"));
        scheduleRender();
      } else {
        active.abort();
      }
      return;
    }
    if (cancelOnly) return;
    if (state.voiceAvailable === undefined) {
      void fetchVoiceStatus().then((avail) => {
        if (cleanedUp) return;
        if (avail) {
          toggleVoiceRecording(false);
        } else {
          commitLines(
            formatNoticeBlock(
              "voice input is not configured — run `herald voice setup`",
              getSize().cols,
              theme,
              "system",
            ),
          );
        }
      });
      return;
    }
    if (state.voiceAvailable !== true) {
      commitLines(
        formatNoticeBlock(
          "voice input is not configured — run `herald voice setup`",
          getSize().cols,
          theme,
          "system",
        ),
      );
      return;
    }
    const ctrl = new AbortController();
    voiceAbort = ctrl;
    voiceCancelled = false;
    state.recordingVoice = { startedAtMs: Date.now() };
    voiceTickTimer = setInterval(() => {
      if (!cleanedUp && state.recordingVoice != null) scheduleRender();
    }, 500);
    scheduleRender();
    const recorder = opts.recordVoice ?? defaultRecordVoice;
    void recorder({ signal: ctrl.signal })
      .then(async (rec) => {
        if (voiceAbort !== ctrl || voiceCancelled || cleanedUp) {
          if (voiceAbort === ctrl) {
            stopVoiceTick();
            voiceAbort = null;
            state.recordingVoice = null;
            scheduleRender();
          }
          return;
        }
        stopVoiceTick();
        voiceAbort = null;
        state.recordingVoice = null;
        if (!rec.ok) {
          commitLines(formatNoticeBlock(`voice unavailable: ${rec.error}`, getSize().cols, theme, "error"));
          scheduleRender();
          return;
        }
        state.localActivity = "Transcribing voice...";
        state.localActivityStartedAtMs = Date.now();
        scheduleRender();
        try {
          const dataBase64 = Buffer.from(rec.audioBytes).toString("base64");
          const res = await fetch(`http://${host}:${opts.port}/api/voice/transcribe`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ dataBase64, mimeType: rec.mimeType, fileName: rec.fileName }),
          });
          const body = (await res.json()) as { ok?: boolean; text?: string; error?: string; hint?: string };
          if (!res.ok || !body.ok || !body.text) {
            const msg = body.error || `HTTP ${res.status}`;
            commitLines(
              formatNoticeBlock(
                `voice transcription failed: ${msg}${body.hint ? ` (${body.hint})` : ""}`,
                getSize().cols,
                theme,
                "error",
              ),
            );
            return;
          }
          const transcript = body.text.trim();
          const cur = editor.value;
          editor.setValue(cur.length > 0 ? `${cur}${cur.endsWith(" ") ? "" : " "}${transcript}` : transcript);
          slashDismissed = false;
          slashSelectedIndex = 0;
          commitLines(formatNoticeBlock(`🎙 transcribed: ${transcript}`, getSize().cols, theme, "system"));
        } catch (err) {
          commitLines(
            formatNoticeBlock(
              `voice transcription failed: ${err instanceof Error ? err.message : String(err)}`,
              getSize().cols,
              theme,
              "error",
            ),
          );
        } finally {
          state.localActivity = null;
          state.localActivityStartedAtMs = null;
          scheduleRender();
        }
      })
      .catch((err: unknown) => {
        if (voiceAbort === ctrl) {
          stopVoiceTick();
          voiceAbort = null;
          state.recordingVoice = null;
        }
        if (!cleanedUp) {
          commitLines(
            formatNoticeBlock(
              `voice recording failed: ${err instanceof Error ? err.message : String(err)}`,
              getSize().cols,
              theme,
              "error",
            ),
          );
          scheduleRender();
        }
      });
  };

  let lastAssistantReply: string | null = null;
  let lastTurnToolCalls: TuiToolCall[] | null = null;
  const pendingQueuedMessages: Array<{ content: string; files: string[] }> = [];
  const flushPendingQueuedMessage = (): void => {
    const next = pendingQueuedMessages.shift();
    if (!next) return;
    liveItemsCommitted = true;
    commitLines([
      ...formatUserBlock(
        { source: "cli", content: next.content, ...(next.files.length > 0 ? { files: next.files } : {}) },
        getSize().cols,
        theme,
      ),
      "",
    ]);
    commitInlineImages(next.files, Math.min(32, getSize().cols - 4));
  };
  let watchedTaskId: string | null = null;

  let ws: WebSocket | null = null;
  let lastMessageId = 0;
  const isFreshMessageId = createMessageDeduper();
  let connectCount = 0;
  let reconnectAttempt = 0;
  let approvalVersion = 0;

  let activeTurnId: number | null = null;
  let activeTurnItem: Extract<TuiItem, { kind: "assistant" }> | null = null;
  let activeTurnTrailing: string[] = [];
  let activeTurnEnding = false;
  let activeTurnError = "";
  let turnErrorTimer: ReturnType<typeof setTimeout> | null = null;

  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let statusTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let resolveFinished: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const getSize = (): { cols: number; rows: number } => ({
    cols: Math.max(1, output.columns || 80),
    rows: Math.max(1, output.rows || 24),
  });

  const syncApprovalSelection = (): void => {
    const activeId = state.pendingApprovals[0]?.id ?? null;
    if (activeId !== lastActiveApprovalId) {
      lastActiveApprovalId = activeId;
      approvalSelectedIndex = 0;
      activeApprovalAppearedAt = activeId !== null ? Date.now() : 0;
      activeApprovalRenderedId = null;
    }
  };

  const buildBannerData = (): BannerData => ({
    profile: state.profile,
    version: state.version ?? CLI_VERSION,
    executionMode: state.executionMode ?? "gated",
    hubModel: state.models?.hub ?? "",
    workerModel: state.models?.worker ?? "",
    telegramEnabled: state.telegramEnabled,
    skillsCount: state.skillsCount ?? 0,
    mcpCount: state.mcpCount ?? 0,
    projectsCount: state.projects?.length ?? 0,
    projectNames: (state.projects ?? []).map((p) => p.slug || p.name),
    counts: state.counts,
    activeTasks: state.activeTasks ?? [],
  });

  const moveDockTopSeq = (): string => {
    let seq = "";
    if (dockCursorRow > 0) {
      const safeUp = Math.min(dockCursorRow, Math.max(0, getSize().rows - 1));
      if (safeUp > 0) seq += `\x1b[${safeUp}A`;
    }
    seq += "\r\x1b[J";
    return seq;
  };

  const renderDockFragment = (): { text: string; cursorRow: number } => {
    const { cols, rows } = getSize();
    const nowMs = Date.now();
    const visibleApprovalId = state.picker == null ? (state.pendingApprovals[0]?.id ?? null) : null;
    if (visibleApprovalId !== null && activeApprovalRenderedId !== visibleApprovalId) {
      activeApprovalRenderedId = visibleApprovalId;
      activeApprovalAppearedAt = nowMs;
    }
    const built = buildDockRows(state, editor, cols, rows, theme, {
      slashSelectedIndex,
      slashDismissed,
      approvalSelectedIndex,
      expandedTools: state.expandedTools,
      nowMs,
    });
    const up = Math.max(0, built.lines.length - 1 - built.cursorRow);
    let text = built.lines.join("\n");
    if (up > 0) text += `\x1b[${up}A`;
    text += `\x1b[${built.cursorCol}G`;
    return { text, cursorRow: built.cursorRow };
  };

  const syncTerminalTitle = (): void => {
    if (!terminalEntered || !output.isTTY) return;
    const nextTitle = formatTerminalTabTitle(state, activeTurnId !== null || state.busy);
    let ringBell = false;
    if (state.pendingApprovals.length === 0) {
      alertedApprovalIds.clear();
    } else {
      for (const ap of state.pendingApprovals) {
        if (!alertedApprovalIds.has(ap.id)) {
          alertedApprovalIds.add(ap.id);
          ringBell = true;
        }
      }
    }
    const blockedCount = state.counts?.blocked ?? 0;
    if (blockedCount > lastBlockedCount) {
      ringBell = true;
    }
    lastBlockedCount = blockedCount;
    if (nextTitle !== lastTerminalTitle || ringBell) {
      let seq = "";
      if (nextTitle !== lastTerminalTitle) {
        seq += `\x1b]0;${nextTitle}\x07`;
        lastTerminalTitle = nextTitle;
      }
      if (ringBell) seq += "\x07";
      try {
        output.write(seq);
      } catch {
        // Output may already be closed.
      }
    }
  };

  const renderDockNow = (): void => {
    if (cleanedUp) return;
    syncTerminalTitle();
    const { text, cursorRow } = renderDockFragment();
    output.write(`${SYNC_START}${CURSOR_HIDE}${moveDockTopSeq()}${DECAWM_DISABLE}${text}${DECAWM_ENABLE}${CURSOR_SHOW}${SYNC_END}`);
    dockCursorRow = cursorRow;
  };

  const commitLines = (lines: string[]): void => {
    if (cleanedUp || lines.length === 0) return;
    const { text, cursorRow } = renderDockFragment();
    const block = `${lines.join("\n")}\n`;
    output.write(`${SYNC_START}${CURSOR_HIDE}${moveDockTopSeq()}${block}${DECAWM_DISABLE}${text}${DECAWM_ENABLE}${CURSOR_SHOW}${SYNC_END}`);
    dockCursorRow = cursorRow;
  };

  const commitBanner = (): void => {
    commitLines([...renderWelcomeBanner(buildBannerData(), getSize().cols, theme), ""]);
  };

  const maybeWarnVersionMismatch = (): void => {
    if (cleanedUp || versionMismatchWarned) return;
    const notice = formatVersionMismatchNotice(state.version, CLI_VERSION);
    if (notice === null) return;
    versionMismatchWarned = true;
    liveItemsCommitted = true;
    commitLines(formatNoticeBlock(notice, getSize().cols, theme, "system"));
  };

  const scheduleRender = (): void => {
    if (cleanedUp || renderTimer !== null) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderDockNow();
    }, RENDER_COALESCE_MS);
  };

  const clearAndReprintBanner = (): void => {
    if (cleanedUp) return;
    if (turnErrorTimer !== null) {
      clearTimeout(turnErrorTimer);
      turnErrorTimer = null;
    }
    activeTurnItem = null;
    activeTurnId = null;
    activeTurnTrailing = [];
    activeTurnEnding = false;
    activeTurnError = "";
    state.streamingItem = null;
    state.busy = false;
    state.activeTool = null;
    state.activeToolStartedAtMs = null;
    stopSpinnerTimer();
    output.write(`${CLEAR_SCREEN_HOME}${terminalModesEnable()}`);
    dockCursorRow = 0;
    commitBanner();
  };

  const redrawScreenPreservingTurn = (): void => {
    if (cleanedUp) return;
    output.write(`${CLEAR_SCREEN_HOME}${terminalModesEnable()}`);
    dockCursorRow = 0;
    commitBanner();
  };

  const stopSpinnerTimer = (): void => {
    if (spinnerTimer !== null) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    state.spinnerFrame = 0;
  };

  const syncSpinnerTimer = (): void => {
    const active = state.busy || (state.localActivity !== null && state.localActivity !== undefined && state.localActivity.length > 0);
    if (active && !cleanedUp) {
      if (spinnerTimer === null) {
        spinnerTimer = setInterval(() => {
          state.spinnerFrame = (state.spinnerFrame + 1) % SPINNER_FRAMES.length;
          scheduleRender();
        }, SPINNER_INTERVAL_MS);
      }
    } else {
      stopSpinnerTimer();
    }
  };

  const recordAssistantReplyIfReal = (msg: { taskId?: string | null; role: string; content: string }): void => {
    if (msg.role !== "assistant") return;
    if (isSystemNotice({ taskId: msg.taskId ?? null, content: msg.content })) return;
    if (msg.content.length > 0) lastAssistantReply = msg.content;
  };

  const commitHistoryItems = (messages: HistoryMessage[]): void => {
    if (historyCommitted || cleanedUp) return;
    const { cols } = getSize();
    const lines: string[] = [];
    for (const message of messages) {
      if (typeof message.id === "number") {
        if (message.id > lastMessageId) lastMessageId = message.id;
        if (!isFreshMessageId(message.id)) continue;
      }
      if (message.role === "user") {
        lines.push(...formatUserBlock({ source: message.source, content: message.content }, cols, theme), "");
      } else if (message.role === "assistant") {
        if (isSystemNotice({ taskId: message.taskId ?? null, content: message.content })) {
          lines.push(...formatNoticeBlock(message.content, cols, theme, "system"));
        } else {
          recordAssistantReplyIfReal(message);
          lines.push(...formatAssistantBlock({ content: message.content }, cols, theme), "");
        }
      } else {
        lines.push(...formatNoticeBlock(message.content, cols, theme, "system"));
      }
    }
    if (lines.length > 0) {
      historyCommitted = true;
      commitLines([formatHistoryDivider(cols, theme), ...lines]);
    }
  };

  const finalizeErroredTurn = (): void => {
    if (turnErrorTimer !== null) {
      clearTimeout(turnErrorTimer);
      turnErrorTimer = null;
    }
    if (!activeTurnEnding) return;
    const nowMs = Date.now();
    const captured = activeTurnItem;
    if (captured !== null) {
      captured.streaming = false;
      for (const tc of captured.toolCalls ?? []) {
        if (tc.status !== "done") {
          tc.status = "done";
          tc.endedAtMs = tc.endedAtMs ?? nowMs;
        }
      }
      if (captured.toolCalls && captured.toolCalls.length > 0) {
        lastTurnToolCalls = captured.toolCalls.map((tc) => ({ ...tc }));
      }
    }
    const filteredTrailing = activeTurnTrailing.filter((entry) => !isStaleApprovalNotice(entry, true));
    const text =
      filteredTrailing.length > 0 ? filteredTrailing.join("\n\n") : activeTurnError;
    activeTurnItem = null;
    activeTurnId = null;
    activeTurnTrailing = [];
    activeTurnEnding = false;
    activeTurnError = "";
    state.streamingItem = null;
    state.busy = false;
    state.activeTool = null;
    state.activeToolStartedAtMs = null;
    syncSpinnerTimer();
    if (text.length > 0) {
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(text, getSize().cols, theme, "error"));
    }
    flushPendingQueuedMessage();
    if (text.length === 0) {
      scheduleRender();
    }
  };

  const finish = (): void => {
    if (finishedOnce) return;
    finishedOnce = true;
    resolveFinished();
  };

  const requestExit = (): void => {
    if (intentionalClose) {
      finish();
      return;
    }
    intentionalClose = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      ws?.close(1000, "bye");
    } catch {
      // Ignore close errors during shutdown.
    }
    finish();
  };

  const fetchStatus = async (): Promise<void> => {
    const versionAtStart = approvalVersion;
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/status`, {
        headers: authHeaders,
        signal: shutdownAbort.signal,
      });
      if (!res.ok || cleanedUp) return;
      const body = (await res.json()) as StatusResponse;
      if (cleanedUp) return;
      if (typeof body.profile === "string" && body.profile.length > 0) {
        state.profile = body.profile;
      }
      if (typeof body.version === "string" && body.version.length > 0) {
        state.version = body.version;
        if (bannerCommitted) maybeWarnVersionMismatch();
      }
      if (typeof body.executionMode === "string" && body.executionMode.length > 0) {
        state.executionMode = body.executionMode;
      }
      if (typeof body.maxInProgress === "number" && Number.isInteger(body.maxInProgress) && body.maxInProgress >= 1) {
        state.maxInProgress = body.maxInProgress;
      }
      if (typeof body.quotaFloorPct === "number" && Number.isInteger(body.quotaFloorPct) && body.quotaFloorPct >= 0 && body.quotaFloorPct <= 95) {
        state.quotaFloorPct = body.quotaFloorPct;
      }
      if (body.updateAvailable !== null && typeof body.updateAvailable === "object") {
        const u = body.updateAvailable as { current?: unknown; latest?: unknown };
        if (typeof u.current === "string" && typeof u.latest === "string" && u.latest.length > 0) {
          state.updateAvailable = { current: u.current, latest: u.latest };
        }
      } else if (body.updateAvailable === null) {
        state.updateAvailable = null;
      }
      if (Array.isArray(body.skills)) {
        state.skills = body.skills.filter(
          (s): s is { name: string; description: string; scope: string } =>
            s !== null && typeof s === "object" && typeof (s as { name?: unknown }).name === "string",
        );
      }
      if (body.models !== null && typeof body.models === "object") {
        const m = body.models as Record<string, unknown>;
        state.models = {
          hub: typeof m.hub === "string" ? m.hub : "",
          worker: typeof m.worker === "string" ? m.worker : "",
          judge: typeof m.judge === "string" ? m.judge : "",
        };
      }
      if (typeof body.telegramEnabled === "boolean") {
        state.telegramEnabled = body.telegramEnabled;
      }
      if (typeof body.skillsCount === "number" && Number.isFinite(body.skillsCount)) {
        state.skillsCount = body.skillsCount;
      }
      if (typeof body.mcpCount === "number" && Number.isFinite(body.mcpCount)) {
        state.mcpCount = body.mcpCount;
      }
      if (Array.isArray(body.projects)) {
        state.projects = body.projects as Array<{ slug: string; name: string; defaultBranch: string }>;
      }
      if (Array.isArray(body.activeTasks)) {
        state.activeTasks = body.activeTasks as TuiActiveTask[];
      }
      if (body.counts !== null && typeof body.counts === "object") {
        state.counts = body.counts as Partial<Record<TaskStatus, number>>;
      }
      if (body.hubSession !== null && typeof body.hubSession === "object") {
        const hs = body.hubSession as Record<string, unknown>;
        if (typeof hs.messageCount === "number" && typeof hs.recommendReset === "boolean") {
          state.hubSession = {
            sessionId: typeof hs.sessionId === "string" ? hs.sessionId : null,
            messageCount: hs.messageCount,
            startedAt: typeof hs.startedAt === "number" ? hs.startedAt : null,
            ageSec: typeof hs.ageSec === "number" ? hs.ageSec : null,
            recommendReset: hs.recommendReset,
          };
        }
      } else if (body.hubSession === null) {
        state.hubSession = null;
      }
      if (versionAtStart === approvalVersion && Array.isArray(body.pendingApprovals)) {
        const incoming = (body.pendingApprovals as TuiApprovalRecord[]).filter(
          (a) => !recentlyResolvedApprovalIds.has(a.id),
        );
        const incomingIds = new Set(incoming.map((a) => a.id));
        for (const prev of state.pendingApprovals) {
          if (!incomingIds.has(prev.id)) {
            recordResolvedApproval(prev.id);
          }
        }
        state.pendingApprovals = sortApprovalsNewestFirst(incoming);
        syncApprovalSelection();
      }
      if (bannerCommitted) scheduleRender();
    } catch {
      // Best-effort status polling.
    }
  };

  let pendingHistoryMessages: HistoryMessage[] = [];
  const fetchRecentHistory = async (): Promise<void> => {
    if (historyFetched) return;
    historyFetched = true;
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/messages?tail=1&limit=${INITIAL_HISTORY_LIMIT}`, {
        headers: authHeaders,
        signal: shutdownAbort.signal,
      });
      if (!res.ok || cleanedUp) return;
      const body = (await res.json()) as { messages?: HistoryMessage[] };
      if (cleanedUp) return;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      editor.seedHistory(
        messages
          .filter((m) => m.role === "user" && typeof m.content === "string" && m.content.trim().length > 0)
          .map((m) => m.content),
      );
      if (!bannerCommitted) {
        pendingHistoryMessages = messages;
        return;
      }
      // Late response after 400ms fallback: avoid committing stale history underneath live scrollback.
      if (!liveItemsCommitted) {
        commitHistoryItems(messages);
      } else {
        for (const message of messages) {
          if (typeof message.id === "number") {
            if (message.id > lastMessageId) lastMessageId = message.id;
            isFreshMessageId(message.id);
          }
        }
      }
    } catch {
      // Best-effort history fetch.
    }
  };

  const resolveApproval = async (
    allow: boolean,
    id: string,
    scope: ApprovalScope = "once",
  ): Promise<void> => {
    try {
      const payload: { allow: boolean; source: string; scope?: ApprovalScope } = {
        allow,
        source: "cli",
        scope,
      };
      const res = await fetch(`http://${host}:${opts.port}/api/approvals/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (cleanedUp) return;
      const { cols } = getSize();
      if (res.status === 401) {
        commitLines(formatNoticeBlock("unauthorized: check daemon.token", cols, theme, "error"));
      } else {
        const body = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
        if (res.ok && body?.ok === true) {
          approvalVersion += 1;
          recordResolvedApproval(id);
          state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== id);
          syncApprovalSelection();
          const scopeSuffix = allow && scope !== "once" ? ` (${scope})` : "";
          commitLines(
            formatNoticeBlock(allow ? `✓ approved ${id}${scopeSuffix}` : `✕ denied ${id}`, cols, theme, "system"),
          );
          void fetchStatus();
        } else if (body?.reason === "already_resolved") {
          approvalVersion += 1;
          recordResolvedApproval(id);
          state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== id);
          syncApprovalSelection();
          commitLines(formatNoticeBlock("already resolved", cols, theme, "system"));
        } else {
          commitLines(formatNoticeBlock("unknown approval id", cols, theme, "system"));
        }
      }
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("approval request failed", getSize().cols, theme, "error"));
      }
    }
  };

  const sendFrame = (frame: unknown): boolean => {
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      commitLines(formatNoticeBlock("(not connected)", getSize().cols, theme, "error"));
      return false;
    }
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      commitLines(formatNoticeBlock("(send failed: connection closed)", getSize().cols, theme, "error"));
      return false;
    }
  };

  const commitInlineImages = (filePaths: readonly string[], maxCols: number): void => {
    if (imageProtocol === "none" || filePaths.length === 0) return;
    const seen = new Set<string>();
    for (const filePath of filePaths) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const seq = renderInlineTerminalImage(filePath, {
        protocol: imageProtocol,
        maxCols: Math.max(4, Math.floor(maxCols)),
      });
      if (seq !== null) commitLines([seq]);
    }
  };

  const stagePastedFiles = (paths: readonly string[]): number => {
    let added = 0;
    const stagedNotices: string[] = [];
    for (const filePath of paths) {
      if (state.attachments.some((a) => a.path === filePath)) continue;
      const attachment = describeAttachment(filePath);
      if (attachment === null) continue;
      state.attachments.push(attachment);
      added += 1;
      stagedNotices.push(`📎 attached: ${attachment.name} (${formatBytes(attachment.bytes)})`);
    }
    if (stagedNotices.length > 0) {
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(stagedNotices.join("\n"), getSize().cols, theme, "system"));
    }
    return added;
  };

  const sendStagedMessage = (content: string): void => {
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      commitLines(formatNoticeBlock("(not connected)", getSize().cols, theme, "error"));
      return;
    }
    const attachments = [...state.attachments];
    if (
      !sendFrame({
        type: "message",
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    ) {
      return;
    }
    state.attachments.length = 0;
    const files = attachments.map((a) => a.path);
    if (state.busy) {
      pendingQueuedMessages.push({ content, files });
      scheduleRender();
      return;
    }
    liveItemsCommitted = true;
    commitLines([
      ...formatUserBlock(
        { source: "cli", content, ...(files.length > 0 ? { files } : {}) },
        getSize().cols,
        theme,
      ),
      "",
    ]);
    commitInlineImages(files, Math.min(32, getSize().cols - 4));
  };

  const formatTaskActivityLine = (activity: {
    phase: string;
    summary: string;
  }): string[] => {
    const phase = sanitizeSingleLine(activity.phase);
    const summary = sanitizeSingleLine(activity.summary);
    const line = `  ${theme.sky("⚙")} ${theme.dim(`[${phase}]`)} ${theme.muted(summary)}`;
    return [truncateAnsi(line, getSize().cols)];
  };

  const handleLocalTaskCommand = async (rawArgs: string): Promise<void> => {
    const tokens = rawArgs.trim().split(/\s+/).filter((t) => t.length > 0);
    const sub = (tokens[0] ?? "").toLowerCase();
    const { cols } = getSize();

    if (sub === "unwatch") {
      if (watchedTaskId === null) {
        commitLines(formatNoticeBlock("not watching any task", cols, theme, "system"));
      } else {
        const prev = watchedTaskId;
        watchedTaskId = null;
        commitLines(formatNoticeBlock(`stopped watching ${prev}`, cols, theme, "system"));
      }
      return;
    }

    if (sub === "watch") {
      let targetId = tokens[1] ?? "";
      if (targetId.length === 0) {
        if ((state.activeTasks?.length ?? 0) === 1) {
          targetId = state.activeTasks![0]!.id;
        } else {
          await fetchStatus();
          if (cleanedUp) return;
          if ((state.activeTasks?.length ?? 0) === 1) {
            targetId = state.activeTasks![0]!.id;
          } else {
            commitLines(
              formatNoticeBlock(
                "usage: /task watch <id> | /task unwatch (no single active task found)",
                cols,
                theme,
                "system",
              ),
            );
            return;
          }
        }
      }
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/tasks/${encodeURIComponent(targetId)}`, {
          headers: authHeaders,
          signal: shutdownAbort.signal,
        });
        if (cleanedUp) return;
        if (!res.ok) {
          commitLines(
            formatNoticeBlock(`failed to load task ${targetId} (HTTP ${res.status})`, cols, theme, "error"),
          );
          return;
        }
        const body = (await res.json()) as {
          activity?: Array<{ taskId: string; phase: string; summary: string }>;
        };
        const recent = Array.isArray(body.activity) ? body.activity : [];
        liveItemsCommitted = true;
        const lines: string[] = [
          ...formatNoticeBlock(`watching ${targetId} (/task unwatch to stop)`, cols, theme, "system"),
        ];
        for (const ev of recent.slice(-20)) {
          lines.push(...formatTaskActivityLine(ev));
        }
        const latest = recent.length > 0 ? recent[recent.length - 1]! : null;
        if (latest && (latest.phase === "done" || latest.phase === "failed" || latest.phase === "blocked")) {
          watchedTaskId = null;
        } else {
          watchedTaskId = targetId;
        }
        commitLines(lines);
      } catch {
        if (!cleanedUp) {
          commitLines(formatNoticeBlock(`failed to load task ${targetId}`, cols, theme, "error"));
        }
      }
      return;
    }

    commitLines(formatNoticeBlock("usage: /task watch <id> | /task unwatch", cols, theme, "system"));
  };

  let usageInFlight = false;
  const handleLocalUsage = async (forceRefresh = false): Promise<void> => {
    if (usageInFlight) return;
    usageInFlight = true;
    state.localActivity = forceRefresh ? "Refreshing quota…" : "Checking quota…";
    state.localActivityStartedAtMs = Date.now();
    syncSpinnerTimer();
    scheduleRender();
    try {
      const qs = forceRefresh ? "?refresh=1" : "";
      const res = await fetch(`http://${host}:${opts.port}/api/usage${qs}`, { headers: authHeaders });
      if (cleanedUp) return;
      if (!res.ok) {
        commitLines(formatNoticeBlock(`failed to fetch quota (HTTP ${res.status})`, getSize().cols, theme, "error"));
        return;
      }
      const snapshot = (await res.json()) as ParsedUsageSnapshot;
      liveItemsCommitted = true;
      commitLines([...renderUsageCard(snapshot, getSize().cols, theme), ""]);
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to fetch quota", getSize().cols, theme, "error"));
      }
    } finally {
      usageInFlight = false;
      state.localActivity = null;
      state.localActivityStartedAtMs = null;
      syncSpinnerTimer();
      scheduleRender();
    }
  };

  const PERMISSION_MODE_DESCRIPTIONS: Record<string, string> = {
    auto: "Smart auto (workspace, projects & temp) + AI supervisor + secret/destructive hard floor",
    workspace: "Auto-allow workspace edits; ask human for shell/outside-workspace",
    "supervised-shell": "Ask human before every shell command",
    strict: "Ask human before every write and shell action",
  };

  const openModelPicker = async (): Promise<void> => {
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
      if (cleanedUp) return;
      if (!res.ok) {
        sendFrame({ type: "command", command: "/model" });
        return;
      }
      const data = (await res.json()) as {
        models?: { hub?: string };
        availableModels?: string[];
      };
      const currentHub = typeof data.models?.hub === "string" ? data.models.hub : "";
      const available = Array.isArray(data.availableModels)
        ? data.availableModels.filter((m): m is string => typeof m === "string" && m.length > 0)
        : [];
      const seen = new Set<string>();
      const options: TuiPickerState["options"] = [
        {
          value: "",
          label: "(agent default)",
          description: "Use the ACP agent's active default model",
          current: currentHub.length === 0,
        },
      ];
      if (currentHub.length > 0 && !seen.has(currentHub)) {
        seen.add(currentHub);
        options.push({ value: currentHub, label: currentHub, current: true });
      }
      for (const id of available) {
        if (seen.has(id)) continue;
        seen.add(id);
        options.push({ value: id, label: id, current: id === currentHub });
      }
      const initialIdx = Math.max(0, options.findIndex((o) => o.current));
      state.picker = {
        kind: "model",
        title: "Select Hub Model",
        subtitle:
          available.length > 0
            ? `${available.length} available models from ACP`
            : "Start a chat turn once to populate available ACP models, or run /model <id>",
        options,
        selectedIndex: initialIdx,
      };
      scheduleRender();
    } catch {
      if (!cleanedUp) sendFrame({ type: "command", command: "/model" });
    }
  };

  const applyPermissionMode = async (mode: string): Promise<void> => {
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ guardrailsMode: mode }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(
          formatNoticeBlock(
            `failed to set permission mode: ${body.error ?? `HTTP ${res.status}`}`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(`✓ permission mode set to "${mode}"`, getSize().cols, theme, "system"));
      void fetchStatus();
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to update permission mode", getSize().cols, theme, "error"));
      }
    }
  };

  const openPermissionsPicker = async (arg: string): Promise<void> => {
    const trimmed = arg.trim().toLowerCase();
    if (trimmed.length > 0) {
      if (!(trimmed in PERMISSION_MODE_DESCRIPTIONS)) {
        commitLines(
          formatNoticeBlock(
            `unknown mode "${trimmed}" (expected auto|workspace|supervised-shell|strict)`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      await applyPermissionMode(trimmed);
      return;
    }
    let currentMode = "workspace";
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
      if (res.ok) {
        const data = (await res.json()) as { guardrails?: { mode?: string } };
        if (typeof data.guardrails?.mode === "string") currentMode = data.guardrails.mode;
      }
    } catch {
      // Fall back to default highlight.
    }
    if (cleanedUp) return;
    const modes = ["auto", "workspace", "supervised-shell", "strict"] as const;
    const options = modes.map((mode) => ({
      value: mode,
      label: mode,
      description: PERMISSION_MODE_DESCRIPTIONS[mode],
      current: mode === currentMode,
    }));
    state.picker = {
      kind: "permissions",
      title: "Select Permission Mode",
      subtitle: `Current mode: ${currentMode}`,
      options,
      selectedIndex: Math.max(0, options.findIndex((o) => o.current)),
    };
    scheduleRender();
  };

  const applyParallelLimit = async (limit: number): Promise<void> => {
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ maxInProgress: limit }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(
          formatNoticeBlock(
            `failed to update max parallel tasks: ${body.error ?? `HTTP ${res.status}`}`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      state.maxInProgress = limit;
      liveItemsCommitted = true;
      commitLines(
        formatNoticeBlock(
          `✓ max parallel tasks set to ${limit}${limit === 1 ? " (sequential)" : ""}`,
          getSize().cols,
          theme,
          "system",
        ),
      );
      void fetchStatus();
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to update max parallel tasks", getSize().cols, theme, "error"));
      }
    }
  };

  const openParallelPicker = async (arg: string): Promise<void> => {
    const trimmed = arg.trim();
    if (trimmed.length > 0) {
      const parsedNum = Number.parseInt(trimmed, 10);
      if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsedNum) || parsedNum < 1 || parsedNum > 10) {
        commitLines(
          formatNoticeBlock(
            `invalid parallel count "${trimmed}" (expected integer 1–10)`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      await applyParallelLimit(parsedNum);
      return;
    }
    let current = state.maxInProgress ?? 1;
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
      if (res.ok) {
        const data = (await res.json()) as { runtime?: { maxInProgress?: number } };
        if (typeof data.runtime?.maxInProgress === "number" && data.runtime.maxInProgress >= 1) {
          current = data.runtime.maxInProgress;
        }
      }
    } catch {
      // Fall back to cached value.
    }
    if (cleanedUp) return;
    const options = [
      { value: "1", label: "1", description: "Sequential (lowest memory and quota usage)", current: current === 1 },
      { value: "2", label: "2", description: "Two parallel worktrees (recommended for 16–18 GB RAM)", current: current === 2 },
      { value: "3", label: "3", description: "Three parallel worktrees", current: current === 3 },
      { value: "4", label: "4", description: "Four parallel worktrees (heavy memory/quota)", current: current === 4 },
      { value: "5", label: "5", description: "Five parallel worktrees", current: current === 5 },
    ];
    state.picker = {
      kind: "parallel",
      title: "Max Parallel Kanban Tasks",
      subtitle: `Current runtime.maxInProgress: ${current}`,
      options,
      selectedIndex: Math.max(0, options.findIndex((o) => o.current)),
    };
    scheduleRender();
  };

  const handleLocalSandbox = async (arg: string): Promise<void> => {
    const trimmed = arg.trim().toLowerCase();
    if (trimmed.length === 0) {
      let mode = "off";
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
        if (res.ok) {
          const data = (await res.json()) as { guardrails?: { sandbox?: string } };
          if (data.guardrails?.sandbox === "os" || data.guardrails?.sandbox === "off") {
            mode = data.guardrails.sandbox;
          }
        }
      } catch {
        // Fall back to default label.
      }
      if (cleanedUp) return;
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(`OS sandbox: ${mode} · usage: /sandbox <off|os>`, getSize().cols, theme, "system"));
      return;
    }
    if (trimmed !== "off" && trimmed !== "os") {
      commitLines(formatNoticeBlock(`invalid sandbox mode "${trimmed}" (expected off or os)`, getSize().cols, theme, "error"));
      return;
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ guardrailsSandbox: trimmed }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(formatNoticeBlock(body.error ?? `failed to update sandbox (HTTP ${res.status})`, getSize().cols, theme, "error"));
        return;
      }
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(`✓ OS sandbox set to ${trimmed}`, getSize().cols, theme, "system"));
    } catch {
      if (!cleanedUp) commitLines(formatNoticeBlock("failed to reach daemon to update OS sandbox", getSize().cols, theme, "error"));
    }
  };

  const handleLocalBudget = async (arg: string): Promise<void> => {
    const trimmed = arg.trim();
    if (trimmed.length === 0) {
      let budget = 0;
      let used = 0;
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
        if (res.ok) {
          const data = (await res.json()) as { runtime?: { maxTasksPerDay?: number; tasksStartedToday?: number } };
          if (typeof data.runtime?.maxTasksPerDay === "number") budget = data.runtime.maxTasksPerDay;
          if (typeof data.runtime?.tasksStartedToday === "number") used = data.runtime.tasksStartedToday;
        }
      } catch {
        // Fall back to defaults.
      }
      if (cleanedUp) return;
      liveItemsCommitted = true;
      const label = budget === 0 ? `unlimited (${used} started today)` : `${used}/${budget} started today`;
      commitLines(formatNoticeBlock(`daily task budget: ${label} · usage: /budget <0–1000>`, getSize().cols, theme, "system"));
      return;
    }
    const n = Number.parseInt(trimmed, 10);
    if (!/^\d+$/.test(trimmed) || !Number.isInteger(n) || n < 0 || n > 1000) {
      commitLines(formatNoticeBlock(`invalid daily task budget "${trimmed}" (expected integer 0–1000)`, getSize().cols, theme, "error"));
      return;
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ maxTasksPerDay: n }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(formatNoticeBlock(body.error ?? `failed to update budget (HTTP ${res.status})`, getSize().cols, theme, "error"));
        return;
      }
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(`✓ daily task budget set to ${n === 0 ? "unlimited (0)" : `${n}/day`}`, getSize().cols, theme, "system"));
    } catch {
      if (!cleanedUp) commitLines(formatNoticeBlock("failed to reach daemon to update daily task budget", getSize().cols, theme, "error"));
    }
  };

  const handleLocalSleep = async (arg: string): Promise<void> => {
    const trimmed = arg.trim();
    if (trimmed.length === 0) {
      let mode = "off";
      let active = false;
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
        if (res.ok) {
          const data = (await res.json()) as {
            runtime?: { preventSleep?: string; sleepInhibitorActive?: boolean };
          };
          if (typeof data.runtime?.preventSleep === "string") mode = data.runtime.preventSleep;
          active = Boolean(data.runtime?.sleepInhibitorActive);
        }
      } catch {
        // Fall back to defaults.
      }
      if (cleanedUp) return;
      liveItemsCommitted = true;
      commitLines(
        formatNoticeBlock(
          `sleep prevention: ${mode}${active ? " (awake lock active)" : ""} · usage: /sleep off|while-busy|always`,
          getSize().cols,
          theme,
          "system",
        ),
      );
      return;
    }
    const mode = parsePreventSleepArg(trimmed);
    if (mode === null) {
      commitLines(
        formatNoticeBlock(
          `invalid sleep mode "${trimmed}" (expected off, while-busy, or always; aliases: on, busy)`,
          getSize().cols,
          theme,
          "error",
        ),
      );
      return;
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ preventSleep: mode }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(formatNoticeBlock(body.error ?? `failed to update sleep mode (HTTP ${res.status})`, getSize().cols, theme, "error"));
        return;
      }
      liveItemsCommitted = true;
      commitLines(formatNoticeBlock(`✓ sleep prevention set to ${mode}`, getSize().cols, theme, "system"));
    } catch {
      if (!cleanedUp) commitLines(formatNoticeBlock("failed to reach daemon to update sleep mode", getSize().cols, theme, "error"));
    }
  };

  const handleLocalUpdate = async (arg: string): Promise<void> => {
    const sub = arg.trim().toLowerCase();
    if (sub.length === 0 || sub === "check") {
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/update-check`, {
          method: "POST",
          headers: authHeaders,
        });
        if (cleanedUp) return;
        const body = (await res.json()) as {
          ok?: boolean;
          error?: string;
          update?: { current: string; latest: string; updateAvailable: boolean };
        };
        if (!res.ok || !body.ok || !body.update) {
          commitLines(
            formatNoticeBlock(
              body.error ?? "Could not reach npm registry to check for updates.",
              getSize().cols,
              theme,
              "error",
            ),
          );
          return;
        }
        const { current, latest, updateAvailable } = body.update;
        liveItemsCommitted = true;
        if (!updateAvailable) {
          state.updateAvailable = null;
          commitLines(
            formatNoticeBlock(`✅ Herald is up to date (v${current})`, getSize().cols, theme, "system"),
          );
        } else {
          state.updateAvailable = { current, latest };
          commitLines(
            formatNoticeBlock(
              `⬆️ Update available: v${current} -> v${latest} · run /update now to install and restart`,
              getSize().cols,
              theme,
              "system",
            ),
          );
        }
        scheduleRender();
      } catch {
        if (!cleanedUp) {
          commitLines(
            formatNoticeBlock("failed to reach daemon to check for updates", getSize().cols, theme, "error"),
          );
        }
      }
      return;
    }

    if (sub === "now" || sub === "install" || sub === "now --force") {
      state.localActivity = "Updating Herald…";
      state.localActivityStartedAtMs = Date.now();
      scheduleRender();
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/upgrade`, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ force: sub === "now --force" }),
        });
        if (cleanedUp) return;
        const body = (await res.json()) as {
          ok?: boolean;
          status?: string;
          current?: string;
          latest?: string;
          target?: string;
          message?: string;
          hint?: string;
          error?: string;
          alreadyInProgress?: boolean;
        };
        liveItemsCommitted = true;
        if (body.alreadyInProgress) {
          commitLines(formatNoticeBlock("⏳ An update is already in progress.", getSize().cols, theme, "system"));
          return;
        }
        if (body.status === "up-to-date") {
          state.updateAvailable = null;
          commitLines(
            formatNoticeBlock(
              `✅ Herald is up to date (v${body.current ?? state.version ?? CLI_VERSION})`,
              getSize().cols,
              theme,
              "system",
            ),
          );
          return;
        }
        if (body.status === "source-manual") {
          const msg = body.hint ? `${body.message}\n${body.hint}` : (body.message ?? "Manual update required.");
          commitLines(formatNoticeBlock(`ℹ️ ${msg}`, getSize().cols, theme, "system"));
          return;
        }
        if (!res.ok || !body.ok) {
          const detail = body.message ?? body.error ?? `HTTP ${res.status}`;
          const msg = body.hint ? `${detail}\n${body.hint}` : detail;
          commitLines(formatNoticeBlock(`Update failed: ${msg}`, getSize().cols, theme, "error"));
          return;
        }
        if (body.status === "upgraded") {
          const from = body.current ?? state.version ?? CLI_VERSION;
          const to = body.target ?? body.latest ?? from;
          commitLines(
            formatNoticeBlock(
              `⏳ Updating Herald v${from} -> v${to} — restarting daemon…`,
              getSize().cols,
              theme,
              "system",
            ),
          );
          return;
        }
        commitLines(formatNoticeBlock(body.message ?? "Update completed.", getSize().cols, theme, "system"));
      } catch {
        if (!cleanedUp) {
          commitLines(formatNoticeBlock("failed to reach daemon to run update", getSize().cols, theme, "error"));
        }
      } finally {
        if (!cleanedUp) {
          state.localActivity = null;
          state.localActivityStartedAtMs = null;
          scheduleRender();
        }
      }
      return;
    }

    commitLines(formatNoticeBlock("Usage: /update | /update now", getSize().cols, theme, "system"));
  };

  const handleQuotaFloorCommand = async (arg: string): Promise<void> => {
    const trimmed = arg.trim();
    if (trimmed.length === 0) {
      let current = state.quotaFloorPct ?? 0;
      try {
        const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
        if (res.ok) {
          const data = (await res.json()) as { runtime?: { quotaFloorPct?: number } };
          if (typeof data.runtime?.quotaFloorPct === "number" && Number.isInteger(data.runtime.quotaFloorPct)) {
            current = data.runtime.quotaFloorPct;
            state.quotaFloorPct = current;
          }
        }
      } catch {
        // Fall back to cached value.
      }
      if (cleanedUp) return;
      liveItemsCommitted = true;
      commitLines(
        formatNoticeBlock(
          `quota floor: ${current === 0 ? "disabled (0%)" : `${current}%`} · usage: /quota-floor <0–95>`,
          getSize().cols,
          theme,
          "system",
        ),
      );
      return;
    }
    const parsedNum = Number.parseInt(trimmed, 10);
    if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsedNum) || parsedNum < 0 || parsedNum > 95) {
      commitLines(
        formatNoticeBlock(
          `invalid quota floor "${trimmed}" (expected integer 0–95)`,
          getSize().cols,
          theme,
          "error",
        ),
      );
      return;
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ quotaFloorPct: parsedNum }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        commitLines(
          formatNoticeBlock(
            `failed to update quota floor: ${body.error ?? `HTTP ${res.status}`}`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      state.quotaFloorPct = parsedNum;
      liveItemsCommitted = true;
      commitLines(
        formatNoticeBlock(
          parsedNum === 0
            ? "✓ quota floor disabled (0%)"
            : `✓ quota floor set to ${parsedNum}% (dispatcher pauses below ${parsedNum}%)`,
          getSize().cols,
          theme,
          "system",
        ),
      );
      void fetchStatus();
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to update quota floor", getSize().cols, theme, "error"));
      }
    }
  };

  const applyPickerSelection = async (): Promise<void> => {
    const picker = state.picker;
    if (picker == null) return;
    const selected = picker.options[picker.selectedIndex];
    state.picker = null;
    scheduleRender();
    if (!selected) return;

    if (picker.kind === "permissions") {
      await applyPermissionMode(selected.value);
      return;
    }
    if (picker.kind === "parallel") {
      await applyParallelLimit(Number.parseInt(selected.value, 10) || 1);
      return;
    }
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/config`, {
        method: "PATCH",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ models: { hub: selected.value } }),
      });
      if (cleanedUp) return;
      const body = (await res.json()) as { ok?: boolean; error?: string; liveModelApplied?: boolean };
      if (!res.ok || !body.ok) {
        commitLines(
          formatNoticeBlock(
            `failed to switch model: ${body.error ?? `HTTP ${res.status}`}`,
            getSize().cols,
            theme,
            "error",
          ),
        );
        return;
      }
      liveItemsCommitted = true;
      const label = selected.value.length > 0 ? selected.value : "(agent default)";
      const suffix = body.liveModelApplied ? " (applied live)" : " (applies on next session)";
      commitLines(formatNoticeBlock(`✓ hub model set to ${label}${suffix}`, getSize().cols, theme, "system"));
      void fetchStatus();
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to switch hub model", getSize().cols, theme, "error"));
      }
    }
  };

  const handlePasteClipboardImage = async (): Promise<void> => {
    const defaultInbox = path.join(os.homedir(), ".herald", "inbox");
    const saved = opts.pasteClipboardImage
      ? await opts.pasteClipboardImage()
      : await saveClipboardImageMac(defaultInbox);
    if (cleanedUp) return;
    if (saved === null) {
      commitLines(
        formatNoticeBlock(
          "no image found in clipboard (paste a file path or use /attach <path>)",
          getSize().cols,
          theme,
          "system",
        ),
      );
      return;
    }
    stagePastedFiles([saved]);
    scheduleRender();
  };

  const handleLocalTasks = async (): Promise<void> => {
    try {
      const res = await fetch(`http://${host}:${opts.port}/api/tasks`, { headers: authHeaders });
      if (cleanedUp) return;
      if (!res.ok) {
        commitLines(formatNoticeBlock(`failed to load tasks (HTTP ${res.status})`, getSize().cols, theme, "error"));
        return;
      }
      const body = (await res.json()) as { tasks?: TaskRecord[] };
      const tasks = Array.isArray(body.tasks) ? body.tasks : [];
      liveItemsCommitted = true;
      commitLines([...renderTasksCard(tasks, getSize().cols, theme), ""]);
    } catch {
      if (!cleanedUp) {
        commitLines(formatNoticeBlock("failed to load tasks", getSize().cols, theme, "error"));
      }
    }
  };

  const handleLocalUi = async (): Promise<void> => {
    const baseUrl = `http://${host}:${opts.port}/`;
    const launchUrl = `${baseUrl}#token=${encodeURIComponent(opts.token)}`;
    let opened = false;
    if (opts.openUrl !== undefined) {
      try {
        opened = await opts.openUrl(launchUrl);
      } catch {
        opened = false;
      }
    }
    if (cleanedUp) return;
    liveItemsCommitted = true;
    commitLines(
      formatNoticeBlock(
        opened ? `✓ Opened Web UI: ${baseUrl}` : `Web UI: ${baseUrl} (could not open browser)`,
        getSize().cols,
        theme,
        "system",
      ),
    );
  };

  const handleLocalStatus = async (): Promise<void> => {
    await fetchStatus();
    if (cleanedUp) return;
    liveItemsCommitted = true;
    commitBanner();
    if (state.hubSession) {
      commitLines(
        formatNoticeBlock(formatHubSessionLine(state.hubSession), getSize().cols, theme, "system"),
      );
    }
    if ((state.quotaFloorPct ?? 0) > 0) {
      commitLines(
        formatNoticeBlock(
          `quota floor active: ${state.quotaFloorPct}% (dispatcher pauses below ${state.quotaFloorPct}% remaining Gemini quota)`,
          getSize().cols,
          theme,
          "system",
        ),
      );
    }
    if (state.updateAvailable) {
      commitLines(
        formatNoticeBlock(
          `update available: v${state.updateAvailable.current} -> v${state.updateAvailable.latest} · run: herald update`,
          getSize().cols,
          theme,
          "system",
        ),
      );
    }
    const mismatch = formatVersionMismatchNotice(state.version, CLI_VERSION);
    if (mismatch !== null) {
      commitLines(formatNoticeBlock(mismatch, getSize().cols, theme, "system"));
    }
  };

  const handleLocalCopy = async (): Promise<void> => {
    if (lastAssistantReply === null || lastAssistantReply.length === 0) {
      commitLines(formatNoticeBlock("nothing to copy yet", getSize().cols, theme, "system"));
      return;
    }
    let copied = false;
    if (opts.copyText !== undefined) {
      try {
        copied = await opts.copyText(lastAssistantReply);
      } catch {
        copied = false;
      }
    }
    if (cleanedUp) return;
    liveItemsCommitted = true;
    commitLines(
      formatNoticeBlock(
        copied
          ? `✓ Copied last reply (${lastAssistantReply.length} chars)`
          : "could not copy to clipboard",
        getSize().cols,
        theme,
        copied ? "system" : "error",
      ),
    );
  };

  const submitDraft = async (): Promise<void> => {
    slashDismissed = false;
    slashSelectedIndex = 0;
    const raw = editor.submit();
    if (raw.length === 0) {
      if (state.attachments.length > 0) {
        sendStagedMessage("");
      } else {
        scheduleRender();
      }
      return;
    }

    const parsed = parseChatInput(raw);
    switch (parsed.kind) {
      case "empty":
        if (state.attachments.length > 0) sendStagedMessage("");
        break;
      case "exit":
        requestExit();
        return;
      case "approval_usage": {
        const head = (raw.trim().split(/\s+/)[0] ?? "").toLowerCase();
        const allow = head === "/approve" || head === "/a";
        const targetId = state.pendingApprovals[0]?.id;
        if (targetId !== undefined) {
          await resolveApproval(allow, targetId);
        } else {
          commitLines(
            formatNoticeBlock(
              "no pending approvals (usage: /approve <id> | /deny <id>)",
              getSize().cols,
              theme,
              "system",
            ),
          );
        }
        break;
      }
      case "approval":
        await resolveApproval(parsed.allow, parsed.id, parsed.scope ?? "once");
        break;
      case "attach_usage":
        commitLines(formatNoticeBlock("usage: /attach <path>", getSize().cols, theme, "system"));
        break;
      case "attach": {
        try {
          const filePath = path.resolve(parsed.path);
          const check = checkDeliverableFile(filePath, DEFAULT_MAX_ATTACHMENT_BYTES);
          const attachment = check.ok ? describeAttachment(filePath) : null;
          if (attachment === null) {
            commitLines(
              formatNoticeBlock(
                `${check.ok ? "not a regular file" : check.reason}: ${filePath}`,
                getSize().cols,
                theme,
                "error",
              ),
            );
          } else {
            state.attachments.push(attachment);
            commitLines(
              formatNoticeBlock(
                `📎 staged: ${filePath} (${attachment.mimeType}, ${formatBytes(attachment.bytes)})`,
                getSize().cols,
                theme,
                "system",
              ),
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          commitLines(formatNoticeBlock(`attach failed: ${msg}`, getSize().cols, theme, "error"));
        }
        break;
      }
      case "command": {
        const lower = parsed.command.trim().toLowerCase();
        if (lower === "/clear") {
          clearAndReprintBanner();
          break;
        }
        if (lower === "/help") {
          liveItemsCommitted = true;
          commitLines([...renderHelpCard(getSize().cols, theme, { voiceAvailable: state.voiceAvailable }), ""]);
          break;
        }
        if (lower === "/model") {
          await openModelPicker();
          break;
        }
        if (lower === "/permissions" || lower.startsWith("/permissions ")) {
          await openPermissionsPicker(parsed.command.trim().slice("/permissions".length));
          break;
        }
        if (
          lower === "/parallel" ||
          lower.startsWith("/parallel ") ||
          lower === "/concurrency" ||
          lower.startsWith("/concurrency ")
        ) {
          const cmdWord = lower.startsWith("/concurrency") ? "/concurrency" : "/parallel";
          await openParallelPicker(parsed.command.trim().slice(cmdWord.length));
          break;
        }
        if (
          lower === "/quota-floor" ||
          lower.startsWith("/quota-floor ") ||
          lower === "/quotafloor" ||
          lower.startsWith("/quotafloor ")
        ) {
          const cmdWord = lower.startsWith("/quotafloor") ? "/quotafloor" : "/quota-floor";
          await handleQuotaFloorCommand(parsed.command.trim().slice(cmdWord.length));
          break;
        }
        if (lower === "/sandbox" || lower.startsWith("/sandbox ")) {
          await handleLocalSandbox(parsed.command.trim().slice("/sandbox".length));
          break;
        }
        if (lower === "/budget" || lower.startsWith("/budget ")) {
          await handleLocalBudget(parsed.command.trim().slice("/budget".length));
          break;
        }
        if (lower === "/sleep" || lower.startsWith("/sleep ")) {
          await handleLocalSleep(parsed.command.trim().slice("/sleep".length));
          break;
        }
        if (lower === "/update" || lower.startsWith("/update ")) {
          await handleLocalUpdate(parsed.command.trim().slice("/update".length));
          break;
        }
        if (lower === "/tasks") {
          await handleLocalTasks();
          break;
        }
        if (lower === "/usage" || lower.startsWith("/usage ")) {
          const arg = lower.slice("/usage".length).trim();
          void handleLocalUsage(arg === "refresh" || arg === "--refresh" || arg === "-r");
          break;
        }
        if (/^\/task(?:\s+|$)/i.test(parsed.command.trim())) {
          const rest = parsed.command.trim().slice("/task".length);
          await handleLocalTaskCommand(rest);
          break;
        }
        if (lower === "/ui") {
          await handleLocalUi();
          break;
        }
        if (lower === "/status") {
          await handleLocalStatus();
          break;
        }
        if (lower === "/copy") {
          await handleLocalCopy();
          break;
        }
        if (lower === "/voice") {
          toggleVoiceRecording(false);
          break;
        }
        if (lower.startsWith("/voice ")) {
          const rest = parsed.command.trim().slice("/voice".length).trim();
          const parts = rest.split(/\s+/).filter(Boolean);
          const sub = (parts[0] ?? "").toLowerCase();
          if (sub === "lang" || sub === "language") {
            const arg = (parts[1] ?? "").trim().toLowerCase();
            if (arg.length === 0) {
              try {
                const res = await fetch(`http://${host}:${opts.port}/api/config`, { headers: authHeaders });
                if (cleanedUp) break;
                if (!res.ok) {
                  commitLines(formatNoticeBlock(`failed to read voice config (HTTP ${res.status})`, getSize().cols, theme, "error"));
                  break;
                }
                const data = (await res.json()) as { voice?: { language?: string | null } };
                const cur = data.voice?.language;
                const label = cur && cur.toLowerCase() !== "auto" ? cur : "auto (multilingual)";
                liveItemsCommitted = true;
                commitLines(
                  formatNoticeBlock(
                    `voice language: ${label} · usage: /voice lang <auto|en|ru|...>`,
                    getSize().cols,
                    theme,
                    "system",
                  ),
                );
              } catch {
                if (!cleanedUp) {
                  commitLines(formatNoticeBlock("failed to read voice config", getSize().cols, theme, "error"));
                }
              }
              break;
            }
            let normalizedLang: string | null;
            if (arg === "auto" || arg === "none") {
              normalizedLang = null;
            } else if (/^[a-z]{2,3}$/.test(arg)) {
              normalizedLang = arg;
            } else {
              commitLines(
                formatNoticeBlock(
                  `invalid voice language "${arg}" (use "auto" for multilingual or a 2–3 letter ISO code like "en", "ru")`,
                  getSize().cols,
                  theme,
                  "error",
                ),
              );
              break;
            }
            try {
              const res = await fetch(`http://${host}:${opts.port}/api/config`, {
                method: "PATCH",
                headers: { ...authHeaders, "content-type": "application/json" },
                body: JSON.stringify({ voice: { language: normalizedLang } }),
              });
              if (cleanedUp) break;
              const body = (await res.json()) as { ok?: boolean; error?: string };
              if (!res.ok || !body.ok) {
                commitLines(
                  formatNoticeBlock(
                    `failed to update voice language: ${body.error ?? `HTTP ${res.status}`}`,
                    getSize().cols,
                    theme,
                    "error",
                  ),
                );
                break;
              }
              liveItemsCommitted = true;
              commitLines(
                formatNoticeBlock(
                  `✓ voice language set to ${normalizedLang ?? "auto (multilingual)"}`,
                  getSize().cols,
                  theme,
                  "system",
                ),
              );
            } catch {
              if (!cleanedUp) {
                commitLines(formatNoticeBlock("failed to update voice language", getSize().cols, theme, "error"));
              }
            }
            break;
          }
          commitLines(formatNoticeBlock("usage: /voice | /voice lang [auto|en|ru|...]", getSize().cols, theme, "system"));
          break;
        }
        if (isHubChatCommand(parsed.command)) {
          sendFrame({ type: "command", command: parsed.command });
        } else {
          const token = (parsed.command.trim().slice(1).split(/\s+/)[0] ?? "").toLowerCase();
          const isSkill = (state.skills ?? []).some((s) => s.name.toLowerCase() === token);
          if (isSkill) {
            sendStagedMessage(parsed.command);
          } else {
            sendFrame({ type: "command", command: parsed.command });
          }
        }
        break;
      }
      case "message": {
        const pastedPaths = extractPastedFilePaths(parsed.content, DEFAULT_MAX_ATTACHMENT_BYTES);
        if (pastedPaths.length > 0) {
          stagePastedFiles(pastedPaths);
          sendStagedMessage("");
          break;
        }
        sendStagedMessage(parsed.content);
        break;
      }
    }
  };

  const applyHubEvent = (event: HubEvent): void => {
    if (activeTurnEnding && event.type !== "message" && event.type !== "turn_error") {
      finalizeErroredTurn();
    }

    switch (event.type) {
      case "message": {
        const message = event.message as HistoryMessage & { id?: unknown };
        const id = message.id;
        if (typeof id === "number") {
          if (id > lastMessageId) lastMessageId = id;
          if (!isFreshMessageId(id)) return;
        }
        if (message.role === "user") {
          liveItemsCommitted = true;
          commitLines([
            ...formatUserBlock(
              {
                source: message.source,
                content: message.content,
                ...(event.files && event.files.length > 0 ? { files: event.files } : {}),
              },
              getSize().cols,
              theme,
            ),
            "",
          ]);
        } else if (
          activeTurnItem !== null &&
          (activeTurnEnding || message.role === "assistant" || message.role === "system")
        ) {
          activeTurnTrailing.push(message.content);
          recordAssistantReplyIfReal(message);
        } else if (message.role === "system") {
          liveItemsCommitted = true;
          if (isStaleApprovalNotice(message.content, false)) {
            void fetchStatus();
            return;
          }
          commitLines(formatNoticeBlock(message.content, getSize().cols, theme, "system"));
          void fetchStatus();
        } else if (message.role === "assistant") {
          liveItemsCommitted = true;
          if (isSystemNotice({ taskId: message.taskId ?? null, content: message.content })) {
            if (isStaleApprovalNotice(message.content, false)) {
              void fetchStatus();
              return;
            }
            commitLines(formatNoticeBlock(message.content, getSize().cols, theme, "system"));
            void fetchStatus();
          } else {
            recordAssistantReplyIfReal(message);
            commitLines([...formatAssistantBlock({ content: message.content }, getSize().cols, theme), ""]);
          }
        } else {
          liveItemsCommitted = true;
          commitLines(formatNoticeBlock(message.content, getSize().cols, theme, "system"));
        }
        return;
      }
      case "turn_started": {
        state.busy = true;
        state.activeTool = null;
        state.activeToolStartedAtMs = null;
        activeTurnId = event.turnId;
        activeTurnTrailing = [];
        activeTurnEnding = false;
        activeTurnError = "";
        activeTurnItem = { kind: "assistant", content: "", streaming: true, toolCalls: [] };
        state.streamingItem = activeTurnItem;
        syncSpinnerTimer();
        break;
      }
      case "turn_text_reset": {
        if (activeTurnItem === null || event.turnId !== activeTurnId) break;
        activeTurnItem.content = event.text;
        break;
      }
      case "turn_text_delta": {
        if (activeTurnItem === null || event.turnId !== activeTurnId) break;
        const nowMs = Date.now();
        for (const tc of activeTurnItem.toolCalls ?? []) {
          if (tc.status !== "done") {
            tc.status = "done";
            tc.endedAtMs = tc.endedAtMs ?? nowMs;
          }
        }
        state.activeTool = null;
        state.activeToolStartedAtMs = null;
        activeTurnItem.content += event.text;
        break;
      }
      case "turn_tool_call": {
        const nowMs = Date.now();
        const summary = formatToolCallSummary(event.toolCall);
        const rawStatus = (event.toolCall.status ?? "").toLowerCase();
        const status: "active" | "done" = DONE_TOOL_STATUSES.has(rawStatus) ? "done" : "active";
        if (activeTurnItem !== null && event.turnId === activeTurnId) {
          const calls = activeTurnItem.toolCalls ?? (activeTurnItem.toolCalls = []);
          const existing =
            event.toolCall.toolCallId.length > 0
              ? calls.find((c) => c.id === event.toolCall.toolCallId)
              : undefined;
          if (existing !== undefined) {
            if (summary.length > 0) existing.summary = summary;
            existing.status = status;
            if (status === "done" && existing.endedAtMs === undefined) {
              existing.endedAtMs = nowMs;
            }
          } else {
            calls.push({
              id: event.toolCall.toolCallId,
              summary,
              status,
              startedAtMs: nowMs,
              ...(status === "done" ? { endedAtMs: nowMs } : {}),
            });
          }
          if (status === "active") {
            state.activeTool = summary;
            state.activeToolStartedAtMs = existing?.startedAtMs ?? nowMs;
          } else if (state.activeTool === summary) {
            state.activeTool = null;
            state.activeToolStartedAtMs = null;
          }
        } else {
          liveItemsCommitted = true;
          commitLines(formatNoticeBlock(`▶ ${summary}`, getSize().cols, theme, "system"));
          return;
        }
        break;
      }
      case "turn_completed": {
        if (activeTurnItem !== null && event.turnId !== activeTurnId) break;
        const nowMs = Date.now();
        const captured = activeTurnItem;
        const capturedTrailing = activeTurnTrailing;
        activeTurnItem = null;
        activeTurnId = null;
        activeTurnTrailing = [];
        state.streamingItem = null;
        state.busy = false;
        state.activeTool = null;
        state.activeToolStartedAtMs = null;
        state.queuedCount = Math.max(0, state.queuedCount - 1);
        syncSpinnerTimer();

        if (captured !== null) {
          captured.streaming = false;
          for (const tc of captured.toolCalls ?? []) {
            if (tc.status !== "done") {
              tc.status = "done";
              tc.endedAtMs = tc.endedAtMs ?? nowMs;
            }
          }
          if (captured.toolCalls && captured.toolCalls.length > 0) {
            lastTurnToolCalls = captured.toolCalls.map((tc) => ({ ...tc }));
          }
          const finalText = event.text.length > 0 ? event.text : captured.content;
          if (finalText.length > 0) lastAssistantReply = finalText;
          const blockLines = formatAssistantBlock(
            {
              content: finalText,
              streaming: false,
              toolCalls: captured.toolCalls,
              files: event.files,
            },
            getSize().cols,
            theme,
            { expanded: state.expandedTools, nowMs },
          );
          const extraNotices: string[] = [];
          for (const entry of capturedTrailing) {
            if (entry === finalText) continue;
            if (isStaleApprovalNotice(entry, true)) continue;
            extraNotices.push(...formatNoticeBlock(entry, getSize().cols, theme, "system"));
          }
          if (blockLines.length > 0 || extraNotices.length > 0) {
            liveItemsCommitted = true;
            commitLines([
              ...blockLines,
              ...(blockLines.length > 0 ? [""] : []),
              ...extraNotices,
            ]);
            const inlineImages = [
              ...(event.files ?? []),
              ...extractLocalImagePathsFromMarkdown(finalText),
            ];
            commitInlineImages(inlineImages, Math.min(48, getSize().cols - 4));
          }
        }
        flushPendingQueuedMessage();
        void fetchStatus();
        return;
      }
      case "turn_error": {
        if (activeTurnItem === null || event.turnId !== activeTurnId || activeTurnEnding) break;
        activeTurnEnding = true;
        activeTurnError = event.message;
        turnErrorTimer = setTimeout(() => {
          turnErrorTimer = null;
          finalizeErroredTurn();
        }, TRAILING_GRACE_MS);
        void fetchStatus();
        break;
      }
      case "approval_needed": {
        const rec = mapPendingToRecord(event.approval);
        if (recentlyResolvedApprovalIds.has(rec.id)) return;
        approvalVersion += 1;
        state.pendingApprovals = [
          rec,
          ...state.pendingApprovals.filter((a) => a.id !== rec.id),
        ];
        syncApprovalSelection();
        scheduleRender();
        void fetchStatus();
        return;
      }
      case "approval_resolved": {
        approvalVersion += 1;
        recordResolvedApproval(event.approvalId);
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== event.approvalId);
        syncApprovalSelection();
        scheduleRender();
        void fetchStatus();
        return;
      }
      case "task_activity": {
        const act = event.activity;
        const list = state.activeTasks ?? (state.activeTasks = []);
        const idx = list.findIndex((t) => t.id === act.taskId);
        if (idx >= 0) {
          const prev = list[idx]!;
          list[idx] = {
            ...prev,
            phase: act.phase,
            lastTool: act.kind === "tool_call" ? act.summary : (prev.lastTool ?? null),
            lastActivityAt: act.timestamp,
          };
        } else if (
          act.phase === "worktree" ||
          act.phase === "worker" ||
          act.phase === "judge" ||
          act.phase === "finalizer" ||
          act.phase === "integrator"
        ) {
          list.push({
            id: act.taskId,
            title: act.taskId,
            projectSlug: "",
            startedAt: act.timestamp,
            phase: act.phase,
            lastTool: act.kind === "tool_call" ? act.summary : null,
            lastActivityAt: act.timestamp,
          });
        }
        const isTerminal =
          act.phase === "done" || act.phase === "failed" || act.phase === "blocked";
        if (isTerminal) {
          if (idx >= 0) list.splice(idx, 1);
          void fetchStatus();
        }
        if (watchedTaskId === act.taskId) {
          liveItemsCommitted = true;
          commitLines(formatTaskActivityLine(act));
          if (isTerminal) {
            watchedTaskId = null;
          }
          return;
        }
        break;
      }
      case "stopped": {
        const nowMs = Date.now();
        if (activeTurnItem !== null) {
          activeTurnItem.streaming = false;
          for (const tc of activeTurnItem.toolCalls ?? []) {
            if (tc.status !== "done") {
              tc.status = "done";
              tc.endedAtMs = tc.endedAtMs ?? nowMs;
            }
          }
        }
        activeTurnItem = null;
        activeTurnId = null;
        activeTurnTrailing = [];
        pendingQueuedMessages.length = 0;
        activeTurnEnding = false;
        if (turnErrorTimer !== null) {
          clearTimeout(turnErrorTimer);
          turnErrorTimer = null;
        }
        state.streamingItem = null;
        state.busy = false;
        state.activeTool = null;
        state.activeToolStartedAtMs = null;
        state.queuedCount = 0;
        syncSpinnerTimer();
        liveItemsCommitted = true;
        commitLines(formatNoticeBlock(`⏸ stopped (dropped ${event.droppedQueued} queued)`, getSize().cols, theme, "system"));
        return;
      }
      case "session_reset":
        liveItemsCommitted = true;
        commitLines(formatNoticeBlock("↺ hub session reset", getSize().cols, theme, "system"));
        return;
      case "session_reaped":
        liveItemsCommitted = true;
        commitLines(formatNoticeBlock("(hub ACP session reaped after idle)", getSize().cols, theme, "system"));
        return;
      case "usage":
        return;
    }
    scheduleRender();
  };

  const handleHubEvent = (event: HubEvent): void => {
    if (!bannerCommitted) {
      startupEventBuffer.push(event);
      return;
    }
    applyHubEvent(event);
  };

  const completeStartupBanner = (): void => {
    if (bannerCommitted || cleanedUp) return;
    if (startupTimer !== null) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    bannerCommitted = true;
    commitBanner();
    maybeWarnVersionMismatch();
    if (pendingHistoryMessages.length > 0) {
      const batch = pendingHistoryMessages;
      pendingHistoryMessages = [];
      commitHistoryItems(batch);
    }
    if (startupEventBuffer.length > 0) {
      const buffered = startupEventBuffer.splice(0);
      for (const ev of buffered) applyHubEvent(ev);
    }
    scheduleRender();
  };

  const handleKey = (key: TuiKey): void => {
    if (key.type !== "escape") disarmEscClear();

    // Active voice recording intercepts Enter/Ctrl+R (stop) and Esc (cancel).
    if (state.recordingVoice != null) {
      if (key.type === "escape" || (key.type === "ctrl" && key.key === "c")) {
        toggleVoiceRecording(true);
        return;
      }
      if (key.type === "enter" || (key.type === "ctrl" && key.key === "r")) {
        toggleVoiceRecording(false);
        return;
      }
      return;
    }

    // 0. Interactive picker card (/model or /permissions) takes precedence.
    if (state.picker !== null && state.picker !== undefined) {
      const count = state.picker.options.length;
      if (key.type === "up" && count > 0) {
        state.picker.selectedIndex = (state.picker.selectedIndex - 1 + count) % count;
        scheduleRender();
        return;
      }
      if (key.type === "down" && count > 0) {
        state.picker.selectedIndex = (state.picker.selectedIndex + 1) % count;
        scheduleRender();
        return;
      }
      if (key.type === "enter") {
        void applyPickerSelection();
        return;
      }
      if (key.type === "escape" || (key.type === "ctrl" && key.key === "c")) {
        disarmEscClear();
        state.picker = null;
        scheduleRender();
        return;
      }
      return;
    }

    const slashMatches = slashDismissed
      ? []
      : matchSlashCommandEntries(editor.value, state.skills ?? [], {
          voiceAvailable: state.voiceAvailable,
        });
    const slashOpen = slashMatches.length > 0;
    const approvalCardInteractive =
      state.pendingApprovals.length > 0 && editor.value.length === 0 && !slashOpen;

    // 1. Interactive bordered approval card shortcuts when composer is empty.
    if (approvalCardInteractive) {
      const activeApproval = state.pendingApprovals[0]!;
      const targetId = activeApproval.id;
      const activeRule = activeApproval.suggestedRule ?? null;
      const hasRule = activeRule !== null;
      const canAlways = hasRule && activeRule.sessionOnly !== true;
      const optionCount = hasRule ? (canAlways ? 4 : 3) : 2;
      const inGrace = isApprovalInGraceWindow(targetId);
      if (key.type === "up") {
        approvalSelectedIndex = (approvalSelectedIndex - 1 + optionCount) % optionCount;
        scheduleRender();
        return;
      }
      if (key.type === "down") {
        approvalSelectedIndex = (approvalSelectedIndex + 1) % optionCount;
        scheduleRender();
        return;
      }
      if (key.type === "enter") {
        if (inGrace) return;
        if (hasRule && canAlways) {
          if (approvalSelectedIndex === 0) void resolveApproval(true, targetId, "once");
          else if (approvalSelectedIndex === 1) void resolveApproval(true, targetId, "session");
          else if (approvalSelectedIndex === 2) void resolveApproval(true, targetId, "always");
          else void resolveApproval(false, targetId, "once");
        } else if (hasRule) {
          if (approvalSelectedIndex === 0) void resolveApproval(true, targetId, "once");
          else if (approvalSelectedIndex === 1) void resolveApproval(true, targetId, "session");
          else void resolveApproval(false, targetId, "once");
        } else {
          void resolveApproval(approvalSelectedIndex === 0, targetId, "once");
        }
        return;
      }
      if (key.type === "escape") {
        if (inGrace) return;
        void resolveApproval(false, targetId, "once");
        return;
      }
      if (key.type === "text" && key.text.length === 1) {
        if (key.text === "1" || key.text === "y" || key.text === "Y") {
          if (inGrace) return;
          void resolveApproval(true, targetId, "once");
          return;
        }
        if (hasRule && (key.text === "2" || key.text === "s" || key.text === "S")) {
          if (inGrace) return;
          void resolveApproval(true, targetId, "session");
          return;
        }
        if (canAlways && (key.text === "3" || key.text === "a" || key.text === "A")) {
          if (inGrace) return;
          void resolveApproval(true, targetId, "always");
          return;
        }
        if (
          (!hasRule && key.text === "2") ||
          (hasRule && !canAlways && key.text === "3") ||
          (canAlways && key.text === "4") ||
          key.text === "n" ||
          key.text === "N"
        ) {
          if (inGrace) return;
          void resolveApproval(false, targetId, "once");
          return;
        }
      }
    }

    // 2. Interactive `/` slash command palette shortcuts.
    if (slashOpen) {
      const count = slashMatches.length;
      if (key.type === "up") {
        slashSelectedIndex = (slashSelectedIndex - 1 + count) % count;
        scheduleRender();
        return;
      }
      if (key.type === "down") {
        slashSelectedIndex = (slashSelectedIndex + 1) % count;
        scheduleRender();
        return;
      }
      if (key.type === "escape") {
        disarmEscClear();
        slashDismissed = true;
        scheduleRender();
        return;
      }
      if (key.type === "tab") {
        const clamped = ((slashSelectedIndex % count) + count) % count;
        const selected = slashMatches[clamped]!;
        if (count === 1) {
          editor.setValue(selected.needsArgs ? `${selected.cmd} ` : selected.cmd);
        } else {
          const common = longestCommonPrefix(slashMatches.map((entry) => entry.cmd));
          if (common.length > editor.value.length) {
            editor.setValue(common);
          } else {
            editor.setValue(selected.needsArgs ? `${selected.cmd} ` : selected.cmd);
          }
        }
        slashSelectedIndex = 0;
        scheduleRender();
        return;
      }
      if (key.type === "enter") {
        const clamped = ((slashSelectedIndex % count) + count) % count;
        const selected = slashMatches[clamped]!;
        if (selected.needsArgs) {
          editor.setValue(`${selected.cmd} `);
          slashSelectedIndex = 0;
          scheduleRender();
          return;
        }
        editor.setValue(selected.cmd);
        void submitDraft().catch((err: unknown) => {
          if (cleanedUp) return;
          const msg = err instanceof Error ? err.message : String(err);
          commitLines(formatNoticeBlock(msg, getSize().cols, theme, "error"));
        });
        return;
      }
    }

    switch (key.type) {
      case "paste": {
        const pastedPaths = extractPastedFilePaths(key.text, DEFAULT_MAX_ATTACHMENT_BYTES);
        if (pastedPaths.length > 0) {
          stagePastedFiles(pastedPaths);
          slashDismissed = false;
          slashSelectedIndex = 0;
          scheduleRender();
          break;
        }
        editor.insertText(key.text);
        slashDismissed = false;
        slashSelectedIndex = 0;
        scheduleRender();
        break;
      }
      case "text":
        editor.insertText(key.text);
        slashDismissed = false;
        slashSelectedIndex = 0;
        scheduleRender();
        break;
      case "newline":
        editor.insertNewline();
        slashDismissed = false;
        scheduleRender();
        break;
      case "backspace":
        editor.backspace();
        slashDismissed = false;
        slashSelectedIndex = 0;
        scheduleRender();
        break;
      case "delete":
        editor.deleteForward();
        slashDismissed = false;
        slashSelectedIndex = 0;
        scheduleRender();
        break;
      case "left":
        editor.moveLeft();
        scheduleRender();
        break;
      case "right":
        editor.moveRight();
        scheduleRender();
        break;
      case "home":
        editor.moveHome();
        scheduleRender();
        break;
      case "end":
        editor.moveEnd();
        scheduleRender();
        break;
      case "up":
        editor.moveUp();
        scheduleRender();
        break;
      case "down":
        editor.moveDown();
        scheduleRender();
        break;
      case "tab":
      case "page_up":
      case "page_down":
        break;
      case "escape":
        if (!editor.isEmpty) {
          const nowMs = Date.now();
          if (lastEscAt > 0 && nowMs - lastEscAt <= ESC_CLEAR_WINDOW_MS) {
            disarmEscClear();
            editor.clear();
            slashDismissed = false;
            slashSelectedIndex = 0;
            scheduleRender();
          } else {
            disarmEscClear();
            lastEscAt = nowMs;
            state.escClearArmed = true;
            escClearTimer = setTimeout(() => {
              disarmEscClear();
              if (!cleanedUp) scheduleRender();
            }, ESC_CLEAR_WINDOW_MS);
            scheduleRender();
          }
        } else if (state.attachments.length > 0) {
          disarmEscClear();
          state.attachments.length = 0;
          commitLines(formatNoticeBlock("cleared staged attachments", getSize().cols, theme, "system"));
          scheduleRender();
        }
        break;
      case "alt":
        if (key.key === "y") {
          const id = state.pendingApprovals[0]?.id;
          if (id !== undefined) void resolveApproval(true, id);
        } else if (key.key === "n") {
          const id = state.pendingApprovals[0]?.id;
          if (id !== undefined) void resolveApproval(false, id);
        }
        break;
      case "ctrl":
        if (key.key === "a") {
          editor.moveHome();
          scheduleRender();
        } else if (key.key === "e") {
          editor.moveEnd();
          scheduleRender();
        } else if (key.key === "k") {
          editor.killToEnd();
          slashDismissed = false;
          scheduleRender();
        } else if (key.key === "u") {
          editor.clearLine();
          slashDismissed = false;
          slashSelectedIndex = 0;
          scheduleRender();
        } else if (key.key === "w") {
          editor.deleteWordLeft();
          slashDismissed = false;
          slashSelectedIndex = 0;
          scheduleRender();
        } else if (key.key === "r") {
          toggleVoiceRecording(false);
        } else if (key.key === "o") {
          state.expandedTools = !state.expandedTools;
          if (activeTurnItem !== null && (activeTurnItem.toolCalls?.length ?? 0) > 0) {
            scheduleRender();
          } else if (lastTurnToolCalls !== null && lastTurnToolCalls.length > 0) {
            liveItemsCommitted = true;
            if (state.expandedTools) {
              commitLines([
                ...formatToolTree(lastTurnToolCalls, getSize().cols, theme, {
                  expanded: true,
                  streaming: false,
                  nowMs: Date.now(),
                }),
                "",
              ]);
            } else {
              commitLines(
                formatNoticeBlock("tool details collapsed (Ctrl+O to expand)", getSize().cols, theme, "system"),
              );
            }
          } else {
            liveItemsCommitted = true;
            commitLines(
              formatNoticeBlock(
                state.expandedTools
                  ? "tool details: expanded (no tool calls in this session yet)"
                  : "tool details: compact",
                getSize().cols,
                theme,
                "system",
              ),
            );
          }
        } else if (key.key === "l") {
          redrawScreenPreservingTurn();
        } else if (key.key === "v") {
          void handlePasteClipboardImage();
        } else if (key.key === "c") {
          if (!editor.isEmpty) {
            editor.clear();
            slashDismissed = false;
            slashSelectedIndex = 0;
            scheduleRender();
          } else {
            requestExit();
          }
        } else if (key.key === "d") {
          if (editor.isEmpty) requestExit();
        }
        break;
      case "enter":
        if (editor.trailingBackslashesBeforeCursor() % 2 === 1) {
          editor.backspace();
          editor.insertNewline();
          slashDismissed = false;
          scheduleRender();
          break;
        }
        void submitDraft().catch((err: unknown) => {
          if (cleanedUp) return;
          const msg = err instanceof Error ? err.message : String(err);
          commitLines(formatNoticeBlock(msg, getSize().cols, theme, "error"));
        });
        break;
    }
  };

  const parser = createKeyParser(handleKey);

  const scheduleReconnect = (): void => {
    if (finishedOnce || intentionalClose || cleanedUp) return;
    state.connected = false;
    if (reconnectAttempt >= maxReconnectAttempts) {
      state.reconnecting = false;
      state.reconnectDelayMs = null;
      exitCode = CHAT_EXIT_DISCONNECTED;
      finish();
      return;
    }
    const delay = nextReconnectDelayMs(reconnectAttempt, baseDelayMs);
    reconnectAttempt += 1;
    state.reconnecting = true;
    state.reconnectDelayMs = delay;
    scheduleRender();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (finishedOnce || intentionalClose || cleanedUp) return;
      openSocket(lastMessageId);
    }, delay);
  };

  const failFirstConnect = (): void => {
    if (finishedOnce) return;
    firstConnectFailedMessage = `Cannot connect to ws://${host}:${opts.port} — is \`herald daemon\` running?\n`;
    exitCode = CHAT_EXIT_DISCONNECTED;
    finish();
  };

  const openSocket = (after: number | null): void => {
    connectCount += 1;
    const isFirstConnect = connectCount === 1;
    const wsPath = after === null ? "/ws" : `/ws?after=${after}`;
    const sock = new WebSocket(`ws://${host}:${opts.port}${wsPath}`, { headers: authHeaders });
    ws = sock;
    let errored = false;
    let opened = false;

    sock.onopen = () => {
      opened = true;
      reconnectAttempt = 0;
      state.connected = true;
      state.reconnecting = false;
      state.reconnectDelayMs = null;
      if (isFirstConnect) {
        startupTimer = setTimeout(() => {
          startupTimer = null;
          completeStartupBanner();
        }, STARTUP_FALLBACK_MS);
        void Promise.allSettled([fetchStatus(), fetchVoiceStatus(), fetchRecentHistory()]).then(() => {
          completeStartupBanner();
        });
      } else {
        scheduleRender();
        void fetchStatus();
        void fetchVoiceStatus();
      }
    };

    sock.onmessage = (ev: MessageEvent) => {
      let frame: { type?: unknown; event?: unknown; result?: unknown; error?: unknown };
      try {
        frame = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as typeof frame;
      } catch {
        return;
      }
      if (frame.type === "event") {
        handleHubEvent(frame.event as HubEvent);
      } else if (frame.type === "result") {
        const result = frame.result as HandleResult;
        if (!result.ok && result.reason === "idle") {
          commitLines(formatNoticeBlock("nothing to stop.", getSize().cols, theme, "system"));
        } else if (result.ok && typeof result.queued === "number") {
          const waiting = state.busy ? result.queued : Math.max(0, result.queued - 1);
          state.queuedCount = waiting;
          scheduleRender();
        }
      } else if (frame.type === "error") {
        commitLines(
          formatNoticeBlock(
            typeof frame.error === "string" ? frame.error : String(frame.error),
            getSize().cols,
            theme,
            "error",
          ),
        );
      }
    };

    sock.onerror = () => {
      if (intentionalClose || cleanedUp || ws !== sock) return;
      errored = true;
      if (isFirstConnect && !opened) {
        failFirstConnect();
        return;
      }
      scheduleReconnect();
    };

    sock.onclose = () => {
      if (ws !== sock) return;
      if (intentionalClose) {
        finish();
        return;
      }
      if (cleanedUp || errored) return;
      if (isFirstConnect && !opened) {
        failFirstConnect();
        return;
      }
      scheduleReconnect();
    };
  };

  const onData = (chunk: Buffer | string): void => {
    parser.feed(chunk);
  };

  const onInputEnd = (): void => {
    parser.flush();
    requestExit();
  };

  const onResize = (): void => {
    renderDockNow();
  };

  const onSignal = (): void => {
    requestExit();
  };

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    shutdownAbort.abort();
    stopVoiceTick();
    if (voiceAbort !== null) {
      voiceCancelled = true;
      voiceAbort.abort();
      voiceAbort = null;
    }
    disarmEscClear();

    if (startupTimer !== null) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    if (statusTimer !== null) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (turnErrorTimer !== null) {
      clearTimeout(turnErrorTimer);
      turnErrorTimer = null;
    }
    stopSpinnerTimer();
    parser.dispose();

    input.off?.("data", onData);
    input.off?.("end", onInputEnd);
    input.off?.("close", onInputEnd);
    output.off?.("resize", onResize);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    try {
      ws?.close(1000, "closed");
    } catch {
      // Already closed.
    }
    ws = null;

    if (rawModeEnabled) {
      rawModeEnabled = false;
      try {
        input.setRawMode?.(false);
      } catch {
        // Stream may already be destroyed.
      }
    }
    try {
      input.pause?.();
      input.unref?.();
    } catch {
      // Stream may already be destroyed.
    }
    if (terminalEntered) {
      terminalEntered = false;
      try {
        let exitSeq = `${SYNC_START}${CURSOR_HIDE}${moveDockTopSeq()}`;
        if (state.streamingItem !== null && state.streamingItem !== undefined && state.streamingItem.content.length > 0) {
          exitSeq += `${formatAssistantBlock({ ...state.streamingItem, streaming: false }, getSize().cols, theme).join("\n")}\n`;
        }
        if (lastTerminalTitle !== null) {
          exitSeq += "\x1b]0;\x07";
          lastTerminalTitle = null;
        }
        exitSeq += `${DECAWM_ENABLE}${KITTY_KEYBOARD_DISABLE}${MODIFY_OTHER_KEYS_DISABLE}${BRACKETED_PASTE_DISABLE}${CURSOR_SHOW}${SYNC_END}`;
        output.write(exitSeq);
      } catch {
        // Output may already be closed.
      }
    }
    if (firstConnectFailedMessage !== null) {
      try {
        output.write(firstConnectFailedMessage);
      } catch {
        // Ignore write errors during shutdown.
      }
    }
  };

  try {
    output.write(terminalModesEnable());
    terminalEntered = true;
    syncTerminalTitle();
    if (typeof input.setRawMode === "function") {
      input.setRawMode(true);
      rawModeEnabled = true;
    }
    input.resume?.();

    input.on("data", onData);
    input.on("end", onInputEnd);
    input.on("close", onInputEnd);
    output.on?.("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    statusTimer = setInterval(() => {
      void fetchStatus();
    }, STATUS_POLL_INTERVAL_MS);

    renderDockNow();
    openSocket(null);
    await finished;
  } finally {
    cleanup();
  }

  return exitCode;
}
