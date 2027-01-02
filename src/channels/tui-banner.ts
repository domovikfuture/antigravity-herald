// Pure Hermes-style welcome banner and /tasks Kanban summary card for the TUI.

import type { TaskRecord, TaskStatus } from "../kanban/state";
import { formatUsageReset, type ParsedUsageSnapshot, type UsageQuotaEntry } from "../acp/usage";
import { sanitizeSingleLine, truncateAnsi, visibleWidth } from "./tui-markdown";
import { formatDuration, shortenModelName, type TuiTheme } from "./tui-theme";

export interface BannerData {
  profile: string;
  version: string;
  executionMode: string;
  hubModel: string;
  workerModel: string;
  telegramEnabled: boolean;
  skillsCount: number;
  projectsCount: number;
  projectNames: string[];
  counts: Partial<Record<TaskStatus, number>>;
  activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>;
  mcpCount?: number;
}

const HERALD_WORDMARK = [
  "╦ ╦╔═╗╦═╗╔═╗╦  ╔╦╗",
  "╠═╣║╣ ╠╦╝╠═╣║   ║║",
  "╩ ╩╚═╝╩╚═╩ ╩╩═╝═╩╝",
] as const;

const WIDE_BANNER_MIN_COLS = 74;
const MAX_CARD_WIDTH = 96;
const MAX_TASKS_PER_GROUP = 5;

function padRightVisible(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - visibleWidth(text));
  return `${text}${" ".repeat(pad)}`;
}

function topBorder(title: string, boxWidth: number, theme: TuiTheme): string {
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

function bottomBorder(boxWidth: number, theme: TuiTheme): string {
  if (boxWidth < 2) return truncateAnsi(theme.border("╰"), boxWidth);
  return theme.border(`╰${"─".repeat(boxWidth - 2)}╯`);
}

function boxLine(content: string, boxWidth: number, theme: TuiTheme): string {
  if (boxWidth < 4) {
    return truncateAnsi(`${theme.border("│")}${content}`, boxWidth);
  }
  const innerWidth = boxWidth - 4;
  const clipped = truncateAnsi(content, innerWidth);
  const padded = padRightVisible(clipped, innerWidth);
  return `${theme.border("│")} ${padded} ${theme.border("│")}`;
}

function formatBoardCounts(counts: Partial<Record<TaskStatus, number>>, theme: TuiTheme): string {
  const active = counts.in_progress ?? 0;
  const ready = counts.ready ?? 0;
  const blocked = counts.blocked ?? 0;
  const failed = counts.failed ?? 0;
  const waiting = counts.waiting_approval ?? 0;

  const parts: string[] = [
    `${active > 0 ? theme.sky(String(active)) : theme.muted("0")} active`,
    `${ready > 0 ? theme.text(String(ready)) : theme.muted("0")} ready`,
  ];
  if (waiting > 0) parts.push(`${theme.warn(`${waiting}`)} approval`);
  if (blocked > 0) parts.push(`${theme.warn(`${blocked}`)} blocked`);
  if (failed > 0) parts.push(`${theme.error(`${failed}`)} failed`);
  return parts.join(theme.dim(" · "));
}

/**
 * Renders the Hermes-style welcome & telemetry banner.
 * Uses the wide 2-column ASCII wordmark layout at `cols >= 74`, and a compact
 * 3-line rounded card when `cols < 74`. All untrusted fields are sanitized.
 */
export function renderWelcomeBanner(
  data: BannerData,
  cols: number,
  theme: TuiTheme,
  nowSec = Math.floor(Date.now() / 1000),
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const profile = sanitizeSingleLine(data.profile);
  const version = sanitizeSingleLine(data.version);
  const mode = sanitizeSingleLine(data.executionMode);
  const hubModel = sanitizeSingleLine(data.hubModel);
  const workerModel = sanitizeSingleLine(data.workerModel);
  const projectNames = data.projectNames
    .map((name) => sanitizeSingleLine(name).trim())
    .filter((name) => name.length > 0);
  const mcpCount = data.mcpCount !== undefined && data.mcpCount > 0 ? data.mcpCount : null;

  const title = `${theme.sky("◆")} ${theme.bold(theme.bright("herald"))} ${theme.muted(`v${version}`)}`;
  const activeCount = data.counts.in_progress ?? 0;
  const readyCount = data.counts.ready ?? 0;

  if (safeCols < WIDE_BANNER_MIN_COLS) {
    const hubShort = shortenModelName(hubModel, 14);
    const tg = data.telegramEnabled ? theme.success("TG on") : theme.muted("TG off");
    const mcpPart = mcpCount !== null ? ` · MCP ${mcpCount}` : "";
    const summary = `${theme.text(profile)} ${theme.dim("·")} ${theme.muted(mode)} ${theme.dim("·")} ${theme.sky(hubShort)} ${theme.dim("·")} ${tg}${theme.muted(mcpPart)} ${theme.dim("·")} ${activeCount}a/${readyCount}r`;
    return [
      topBorder(title, safeCols, theme),
      boxLine(summary, safeCols, theme),
      bottomBorder(safeCols, theme),
    ];
  }

  const boxWidth = Math.min(safeCols, MAX_CARD_WIDTH);
  const innerWidth = boxWidth - 4;
  const leftWidth = 20;
  const dividerWidth = 3; // " │ "
  const rightWidth = Math.max(10, innerWidth - leftWidth - dividerWidth);
  const labelWidth = 9;
  const valWidth = Math.max(4, rightWidth - labelWidth);

  const hubBudget = Math.max(8, Math.floor((valWidth - 3) / 2));
  const workerBudget = Math.max(8, valWidth - 3 - hubBudget);
  const modelsValue = `${theme.sky(shortenModelName(hubModel, hubBudget))} ${theme.dim("/")} ${theme.indigo(shortenModelName(workerModel, workerBudget))}`;

  const tgValue = data.telegramEnabled ? theme.success("● online") : theme.muted("○ off");
  const skillsValue = `${theme.muted("Skills")} ${theme.text(String(data.skillsCount))}`;
  const mcpValue = mcpCount !== null ? `  ${theme.muted("MCP")} ${theme.text(String(mcpCount))}` : "";
  const statusRow = `${tgValue}  ${skillsValue}${mcpValue}`;

  const projectsValue =
    projectNames.length > 0
      ? `${theme.text(String(data.projectsCount))} ${theme.muted(`(${projectNames.join(", ")})`)}`
      : theme.text(String(data.projectsCount));

  const rightRows: string[] = [
    `${padRightVisible(theme.muted("Profile"), labelWidth)}${theme.bright(profile)} ${theme.muted(`(${mode})`)}`,
    `${padRightVisible(theme.muted("Models"), labelWidth)}${modelsValue}`,
    `${padRightVisible(theme.muted("Telegram"), labelWidth)}${statusRow}`,
    `${padRightVisible(theme.muted("Projects"), labelWidth)}${projectsValue}`,
    `${padRightVisible(theme.muted("Board"), labelWidth)}${formatBoardCounts(data.counts, theme)}`,
  ];

  if (data.activeTasks.length > 0) {
    const first = data.activeTasks[0]!;
    const safeTitle = sanitizeSingleLine(first.title);
    const safeSlug = sanitizeSingleLine(first.projectSlug);
    const elapsed =
      first.startedAt !== null
        ? ` ${theme.dim(formatDuration(Math.max(0, (nowSec - first.startedAt) * 1000)))}`
        : "";
    const extra = data.activeTasks.length > 1 ? theme.muted(` +${data.activeTasks.length - 1}`) : "";
    const activeVal = `${theme.sky("▶")} ${theme.text(safeTitle)} ${theme.muted(`(${safeSlug})`)}${elapsed}${extra}`;
    rightRows.push(`${padRightVisible(theme.muted("Active"), labelWidth)}${activeVal}`);
  }

  const leftSubtitle = truncateAnsi(`${profile} · ${mode}`, 18);
  const leftRows: string[] = [
    theme.wordmarkLine(HERALD_WORDMARK[0], 0),
    theme.wordmarkLine(HERALD_WORDMARK[1], 1),
    theme.wordmarkLine(HERALD_WORDMARK[2], 2),
    theme.muted(leftSubtitle),
  ];

  const totalRows = Math.max(leftRows.length, rightRows.length);
  const divider = ` ${theme.border("│")} `;
  const out: string[] = [topBorder(title, boxWidth, theme)];

  for (let r = 0; r < totalRows; r += 1) {
    const leftCell = padRightVisible(truncateAnsi(leftRows[r] ?? "", leftWidth), leftWidth);
    const rightCell = truncateAnsi(rightRows[r] ?? "", rightWidth);
    out.push(boxLine(`${leftCell}${divider}${rightCell}`, boxWidth, theme));
  }

  out.push(bottomBorder(boxWidth, theme));
  return out;
}

/**
 * Renders the `/tasks` bordered Kanban summary card grouped into In Progress,
 * Needs Attention (`blocked`/`failed`/`waiting_approval`), and Queue
 * (`ready`/`todo`), capped cleanly with `+N more (open /ui for full board)`.
 */
export function renderTasksCard(
  tasks: TaskRecord[],
  cols: number,
  theme: TuiTheme,
  nowSec = Math.floor(Date.now() / 1000),
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const boxWidth = Math.min(safeCols, MAX_CARD_WIDTH);

  const inProgress = tasks.filter((t) => t.status === "in_progress");
  const attention = tasks.filter(
    (t) => t.status === "blocked" || t.status === "failed" || t.status === "waiting_approval",
  );
  const queue = tasks.filter((t) => t.status === "ready" || t.status === "todo");

  const summaryParts: string[] = [];
  if (inProgress.length > 0) summaryParts.push(`${inProgress.length} active`);
  if (attention.length > 0) summaryParts.push(`${attention.length} attention`);
  if (queue.length > 0) summaryParts.push(`${queue.length} queued`);
  const summary = summaryParts.length > 0 ? ` ${theme.muted(`(${summaryParts.join(" · ")})`)}` : "";
  const title = `${theme.sky("◆")} ${theme.bold(theme.bright("Tasks"))}${summary}`;

  const out: string[] = [topBorder(title, boxWidth, theme)];

  if (inProgress.length === 0 && attention.length === 0 && queue.length === 0) {
    out.push(boxLine(theme.muted("No active or queued tasks."), boxWidth, theme));
    out.push(bottomBorder(boxWidth, theme));
    return out;
  }

  let omitted = 0;
  let emittedGroup = false;

  const appendSection = (heading: string, groupTasks: TaskRecord[], renderRow: (t: TaskRecord) => string): void => {
    if (groupTasks.length === 0) return;
    if (emittedGroup) out.push(boxLine("", boxWidth, theme));
    emittedGroup = true;
    out.push(boxLine(heading, boxWidth, theme));
    const shown = groupTasks.slice(0, MAX_TASKS_PER_GROUP);
    omitted += groupTasks.length - shown.length;
    for (const task of shown) {
      out.push(boxLine(renderRow(task), boxWidth, theme));
    }
  };

  appendSection(
    theme.bold(theme.sky("In Progress")),
    inProgress,
    (task) => {
      const id = sanitizeSingleLine(task.id);
      const taskTitle = sanitizeSingleLine(task.title);
      const slug = sanitizeSingleLine(task.projectSlug);
      const elapsed =
        task.startedAt !== null
          ? ` ${theme.dim(formatDuration(Math.max(0, (nowSec - task.startedAt) * 1000)))}`
          : "";
      return `${theme.sky("▶")} ${theme.muted(id)} ${theme.text(taskTitle)} ${theme.dim(`[${slug}]`)}${elapsed}`;
    },
  );

  appendSection(
    theme.bold(theme.warn("Needs Attention")),
    attention,
    (task) => {
      const id = sanitizeSingleLine(task.id);
      const taskTitle = sanitizeSingleLine(task.title);
      const slug = sanitizeSingleLine(task.projectSlug);
      if (task.status === "waiting_approval") {
        return `${theme.warn("⏸")} ${theme.muted(id)} ${theme.text(taskTitle)} ${theme.dim(`[${slug}]`)} ${theme.warn("approval")}`;
      }
      if (task.status === "failed") {
        return `${theme.error("✕")} ${theme.muted(id)} ${theme.text(taskTitle)} ${theme.dim(`[${slug}]`)} ${theme.error("failed")}`;
      }
      return `${theme.warn("!")} ${theme.muted(id)} ${theme.text(taskTitle)} ${theme.dim(`[${slug}]`)} ${theme.warn("blocked")}`;
    },
  );

  appendSection(
    theme.bold(theme.muted("Queue")),
    queue,
    (task) => {
      const id = sanitizeSingleLine(task.id);
      const taskTitle = sanitizeSingleLine(task.title);
      const slug = sanitizeSingleLine(task.projectSlug);
      const icon = task.status === "ready" ? theme.sky("○") : theme.muted("·");
      return `${icon} ${theme.muted(id)} ${theme.text(taskTitle)} ${theme.dim(`[${slug}]`)}`;
    },
  );

  if (omitted > 0) {
    out.push(boxLine("", boxWidth, theme));
    out.push(boxLine(theme.muted(`+${omitted} more (open /ui for full board)`), boxWidth, theme));
  }

  out.push(bottomBorder(boxWidth, theme));
  return out;
}

function shortWindowLabel(entry: UsageQuotaEntry): string {
  if (entry.windowKind === "five_hour") return "5-hour";
  if (entry.windowKind === "weekly") return "Weekly";
  return sanitizeSingleLine(entry.window)
    .replace(/\s*Limit\s+Remaining\s*$/i, "")
    .trim() || "Quota";
}

function renderQuotaBar(percent: number, width: number, theme: TuiTheme): string {
  const safeWidth = Math.max(6, Math.floor(width));
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((clamped / 100) * safeWidth);
  const empty = Math.max(0, safeWidth - filled);
  const fillStr = "█".repeat(filled);
  const emptyStr = "░".repeat(empty);
  const colorize = clamped >= 50 ? theme.success : clamped >= 20 ? theme.warn : theme.error;
  return `${colorize(fillStr)}${theme.dim(emptyStr)}`;
}

/**
 * Renders the `/usage` bordered Quota Card with visual progress bars,
 * color-coded remaining percentages, and human-readable local reset times.
 * Falls back cleanly to error/raw lines when `entries` is empty.
 */
export function renderUsageCard(
  snapshot: ParsedUsageSnapshot,
  cols: number,
  theme: TuiTheme,
  nowMs = Date.now(),
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const boxWidth = Math.min(safeCols, MAX_CARD_WIDTH);
  const innerWidth = Math.max(1, boxWidth - 4);

  const title = `${theme.sky("◆")} ${theme.bold(theme.bright("Antigravity Quota"))}`;
  const out: string[] = [topBorder(title, boxWidth, theme)];

  if (!snapshot.ok) {
    const errMsg = sanitizeSingleLine(snapshot.error ?? (snapshot.raw || "Failed to fetch quota"));
    out.push(boxLine(`${theme.error("✕")} ${theme.error(errMsg)}`, boxWidth, theme));
    out.push(bottomBorder(boxWidth, theme));
    return out;
  }

  if (snapshot.entries.length === 0) {
    const rawLines = snapshot.raw
      .split(/\r?\n/)
      .map((line) => sanitizeSingleLine(line).trim())
      .filter((line) => line.length > 0);
    if (rawLines.length === 0) {
      out.push(boxLine(theme.muted("No quota information available."), boxWidth, theme));
    } else {
      for (const line of rawLines) {
        out.push(boxLine(theme.text(line), boxWidth, theme));
      }
    }
    out.push(bottomBorder(boxWidth, theme));
    return out;
  }

  // Group entries by model family preserving order; within each group show
  // 5-hour before Weekly when both exist.
  const groupOrder: string[] = [];
  const grouped = new Map<string, UsageQuotaEntry[]>();
  for (const entry of snapshot.entries) {
    if (!grouped.has(entry.group)) {
      groupOrder.push(entry.group);
      grouped.set(entry.group, []);
    }
    grouped.get(entry.group)!.push(entry);
  }

  const barWidth = innerWidth >= 68 ? 20 : innerWidth >= 52 ? 14 : 10;
  const labelWidth = 9;

  groupOrder.forEach((groupName, gIdx) => {
    if (gIdx > 0) out.push(boxLine("", boxWidth, theme));
    out.push(boxLine(theme.bold(theme.bright(sanitizeSingleLine(groupName))), boxWidth, theme));
    const entries = [...(grouped.get(groupName) ?? [])].sort((a, b) => {
      const rank = (kind: UsageQuotaEntry["windowKind"]) => (kind === "five_hour" ? 0 : kind === "weekly" ? 1 : 2);
      return rank(a.windowKind) - rank(b.windowKind);
    });
    for (const entry of entries) {
      const label = padRightVisible(theme.muted(shortWindowLabel(entry)), labelWidth);
      const pct = entry.remainingPercent ?? 0;
      const bar = renderQuotaBar(pct, barWidth, theme);
      const pctColor = pct >= 50 ? theme.success : pct >= 20 ? theme.warn : theme.error;
      const pctStr = padRightVisible(theme.bold(pctColor(`${pct}%`)), 5);
      const resetText = formatUsageReset(entry.resetAt, nowMs);
      const resetPart = resetText.length > 0 ? ` ${theme.dim(`resets ${resetText}`)}` : "";
      out.push(boxLine(`  ${label}${bar}  ${pctStr}${resetPart}`, boxWidth, theme));
    }
  });

  if (snapshot.cached === true) {
    const ageSec = Math.max(0, Math.round((nowMs - snapshot.fetchedAt) / 1000));
    const ageLabel =
      ageSec < 60
        ? `${ageSec}s ago`
        : ageSec < 3600
          ? `${Math.floor(ageSec / 60)}m ago`
          : `${Math.floor(ageSec / 3600)}h ago`;
    const note =
      snapshot.refreshing === true
        ? `cached ${ageLabel} · refreshing…`
        : `cached ${ageLabel} · /usage refresh for live fetch`;
    out.push(boxLine(theme.dim(note), boxWidth, theme));
  }

  out.push(bottomBorder(boxWidth, theme));
  return out;
}

export interface TuiPickerOption {
  value: string;
  label: string;
  description?: string;
  current?: boolean;
}

export interface TuiPickerState {
  kind: "model" | "permissions" | "parallel";
  title: string;
  subtitle?: string;
  options: TuiPickerOption[];
  selectedIndex: number;
}

const MAX_PICKER_VISIBLE_ROWS = 8;

/**
 * Renders an interactive rounded bordered arrow-key picker card (used by
 * `/model` and `/permissions` in TUI v3). Fits inside `cols` cleanly.
 */
export function renderPickerCard(
  picker: TuiPickerState,
  cols: number,
  theme: TuiTheme,
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const boxWidth = Math.min(safeCols, MAX_CARD_WIDTH);
  const title = `${theme.sky("◆")} ${theme.bold(theme.bright(sanitizeSingleLine(picker.title)))}`;
  const out: string[] = [topBorder(title, boxWidth, theme)];

  if (picker.subtitle) {
    out.push(boxLine(theme.muted(sanitizeSingleLine(picker.subtitle)), boxWidth, theme));
  }

  const total = picker.options.length;
  if (total === 0) {
    out.push(boxLine(theme.muted("No options available."), boxWidth, theme));
    out.push(bottomBorder(boxWidth, theme));
    return out;
  }

  const selected = Math.max(0, Math.min(total - 1, picker.selectedIndex));
  const maxVisible = Math.min(MAX_PICKER_VISIBLE_ROWS, total);
  let start = 0;
  if (selected >= maxVisible) {
    start = selected - maxVisible + 1;
  }
  const end = Math.min(total, start + maxVisible);

  if (start > 0) {
    out.push(boxLine(theme.dim(`  ↑ ${start} more above`), boxWidth, theme));
  }
  for (let i = start; i < end; i += 1) {
    const opt = picker.options[i]!;
    const isSel = i === selected;
    const cursor = isSel ? theme.sky("❯") : " ";
    const label = sanitizeSingleLine(opt.label);
    const currentTag = opt.current ? ` ${theme.success("● active")}` : "";
    const desc = opt.description ? `  ${theme.muted(sanitizeSingleLine(opt.description))}` : "";
    const labelStyled = isSel ? theme.bold(theme.bright(label)) : theme.text(label);
    out.push(boxLine(`${cursor} ${labelStyled}${currentTag}${desc}`, boxWidth, theme));
  }
  if (end < total) {
    out.push(boxLine(theme.dim(`  ↓ ${total - end} more below`), boxWidth, theme));
  }

  out.push(boxLine(theme.dim("↑/↓ select · Enter apply · Esc cancel"), boxWidth, theme));
  out.push(bottomBorder(boxWidth, theme));
  return out;
}

/**
 * Renders the grouped bordered `/help` card for TUI v3.
 */
export function renderHelpCard(
  cols: number,
  theme: TuiTheme,
  opts?: { voiceAvailable?: boolean },
): string[] {
  const safeCols = Math.max(1, Math.floor(cols));
  const boxWidth = Math.min(safeCols, MAX_CARD_WIDTH);
  const title = `${theme.sky("◆")} ${theme.bold(theme.bright("Herald Help"))}`;
  const out: string[] = [topBorder(title, boxWidth, theme)];
  const showVoice = opts?.voiceAvailable !== false;

  const groups: Array<{ heading: string; rows: Array<[string, string]> }> = [
    {
      heading: "Chat & Files",
      rows: [
        ["/new", "Start a fresh hub session"],
        ["/stop", "Cancel the active turn and clear queued messages"],
        ["/attach <path>", "Attach a local file (or paste/drop paths, Ctrl+V image on macOS)"],
        ...(showVoice ? [["/voice", "Record voice note and transcribe (Ctrl+R)"] as [string, string]] : []),
        ["/copy", "Copy the last assistant reply to clipboard"],
        ["/clear", "Clear screen and reprint banner"],
      ],
    },
    {
      heading: "Board & History",
      rows: [
        ["/tasks", "Show Kanban board summary card"],
        ["/intake <goal>", "Decompose a goal into a proposed dependency wave"],
        ["/task watch <id>", "Stream live worker output (/task unwatch to stop)"],
        ["/search <query>", "Search chat, tasks, and memory facts"],
        ["/skills", "List loaded skills"],
        ["/loop <int> <text>", "Schedule or manage recurring cron jobs"],
      ],
    },
    {
      heading: "Quota & Settings",
      rows: [
        ["/usage", "Show Antigravity quota bars & local reset times"],
        ["/model [id]", "Open interactive model picker or switch directly"],
        ["/permissions [mode]", "Open permission mode picker (auto/workspace/supervised-shell/strict)"],
        ["/parallel [N]", "Set max parallel Kanban tasks (1–5, or interactive picker)"],
        ["/quota-floor [N]", "Pause dispatcher when Gemini quota < N% (0–95)"],
        ["/status", "Refresh live daemon & board summary"],
        ["/retro [days]", "Show operational retrospective (1–90 days, default 7)"],
        ["/doctor", "Run lightweight health checks (config, DB, guardrails, service)"],
        ["/update [now]", "Check for updates or install & restart daemon"],
        ["/ui", "Open the local Web UI in your browser"],
      ],
    },
    {
      heading: "Shortcuts",
      rows: [
        ["Enter / Shift+Enter", "Send message / insert newline (also Alt+Enter, Ctrl+J, \\+Enter)"],
        ["↑ / ↓", "Navigate input history, slash palette, or interactive pickers"],
        ...(showVoice ? [["Ctrl+R", "Start/stop voice recording (Esc cancels)"] as [string, string]] : []),
        ["Ctrl+O / Ctrl+L", "Toggle tool details / redraw screen"],
        ["Ctrl+V / Esc", "Paste clipboard image (macOS) / dismiss picker or clear attachments"],
        ["Ctrl+C / /exit", "Clear draft (or exit when empty) / exit Herald chat"],
      ],
    },
  ];

  groups.forEach((group, idx) => {
    if (idx > 0) out.push(boxLine("", boxWidth, theme));
    out.push(boxLine(theme.bold(theme.sky(group.heading)), boxWidth, theme));
    for (const [cmd, desc] of group.rows) {
      out.push(boxLine(`  ${padRightVisible(theme.bright(cmd), 20)}${theme.muted(desc)}`, boxWidth, theme));
    }
  });

  out.push(bottomBorder(boxWidth, theme));
  return out;
}
