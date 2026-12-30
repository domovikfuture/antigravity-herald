// Concise, copy-pasteable Markdown reports for Herald tasks and waves.

import {
  computeTaskMetrics,
  type TaskAttemptRecord,
  type TaskEventRecord,
  type TaskMetrics,
  type TaskRecord,
  type WaveSummary,
} from "./state";

function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return "—";
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  return formatDuration(ms / 1000);
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/** Renders a PR/standup-ready Markdown report for a single Kanban task. */
export function formatTaskMarkdownReport(
  task: TaskRecord,
  events: readonly TaskEventRecord[],
  attempts: readonly TaskAttemptRecord[] = [],
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const metrics = computeTaskMetrics(task, events, nowSec);
  const lines: string[] = [
    `# ${task.title}`,
    "",
    `- **ID:** \`${task.id}\``,
    `- **Project:** \`${task.projectSlug}\``,
    `- **Status:** \`${task.status}\``,
    `- **Workflow:** \`${task.workflow}\` (\`${task.complexity}\`)`,
    `- **Duration:** ${formatDuration(metrics.durationSec)}`,
    `- **Judge rounds:** ${metrics.judgeRounds}`,
  ];

  if (task.waveId) lines.push(`- **Wave:** \`${task.waveId}\``);
  if (task.branchName) lines.push(`- **Branch:** \`${task.branchName}\``);
  if (task.prUrl) lines.push(`- **PR:** ${task.prUrl}`);

  if (attempts.length > 0) {
    lines.push("", "## Attempts", "", "| # | Role | Model | Duration | Verdict |", "| --- | --- | --- | --- | --- |");
    for (const att of attempts) {
      lines.push(
        `| ${att.attempt} | ${escapeCell(att.kind)} | \`${escapeCell(att.model || "—")}\` | ${formatMs(att.durationMs)} | ${escapeCell(att.verdict ?? "—")} |`,
      );
    }
  }

  if (task.finalCommits.length > 0) {
    lines.push("", "## Commits", "");
    for (const commit of task.finalCommits) {
      lines.push(`- ${commit}`);
    }
  }

  if (task.resultSummary) {
    lines.push("", "## Summary", "", task.resultSummary.trim());
  }

  if (task.errorText) {
    lines.push("", "## Error", "", task.errorText.trim());
  }

  return `${lines.join("\n")}\n`;
}

/** Renders a concise Markdown status table for a wave of tasks. */
export function formatWaveMarkdownReport(
  wave: WaveSummary,
  tasks: readonly TaskRecord[],
  metricsByTaskId: Readonly<Record<string, TaskMetrics>>,
): string {
  const c = wave.counts;
  const lines: string[] = [
    `# Wave \`${wave.waveId}\``,
    "",
    `- **Progress:** ${c.done}/${wave.total} done`,
    `- **Active:** ${c.in_progress} in progress · ${c.ready} ready · ${c.todo} todo`,
    `- **Attention:** ${c.waiting_approval} waiting approval · ${c.blocked} blocked · ${c.failed} failed · ${c.cancelled} cancelled`,
    "",
    "| Task | Project | Status | Workflow | Judge | Branch / PR |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const t of tasks) {
    const m = metricsByTaskId[t.id];
    const judge = m ? String(m.judgeRounds) : "0";
    const ref = t.prUrl
      ? `[PR](${t.prUrl})`
      : t.branchName
        ? `\`${escapeCell(t.branchName)}\``
        : "—";
    lines.push(
      `| \`${t.id}\` ${escapeCell(t.title)} | \`${escapeCell(t.projectSlug)}\` | \`${t.status}\` | \`${t.workflow}\` | ${judge} | ${ref} |`,
    );
  }

  const flagged = tasks.filter((t) => t.status === "blocked" || t.status === "failed");
  if (flagged.length > 0) {
    lines.push("", "## Notes", "");
    for (const t of flagged) {
      const note = t.errorText?.trim() || t.resultSummary?.trim() || "No details recorded.";
      lines.push(`- **\`${t.id}\` (${t.status}):** ${note.replace(/\r?\n/g, " ")}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
