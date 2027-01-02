// Autonomous Coordinator Wake controller (`hub.wakeOn`).
//
// Observes background Kanban events (standalone task_done, task_failed,
// task_blocked, wave_finished) and enqueues a concise, system-triggered
// coordinator turn on HubOrchestrator so the hub agent can review or diagnose,
// summarize cleanly for the user, and propose or execute safe next steps
// instead of leaving unattended tasks or waves in silence.
//
// Anti-loop & rate-limit guarantees:
// - Coalesces bursts of events within `coalesceMs` (default 5 s) into one turn.
// - Enforces `cooldownMs` (default 30 s) between consecutive wakes.
// - Caps consecutive autonomous wakes without human input at
//   `maxConsecutiveWakes` (default 3), resetting on real human input.
// - Never wakes on wave-member task_done events (wave_finished covers waves),
//   cancelled tasks, purely cancelled waves, or after stop().
// - Redacts all secrets before composing the coordinator prompt.

import type { HubWakeEvent } from "../config";
import { redactSecrets } from "../redact";

export type CoordinatorWakeEvent =
  | {
      kind: "task_done";
      taskId: string;
      projectSlug: string;
      title: string;
      summary?: string | null;
      branchName?: string | null;
      prUrl?: string | null;
      waveId?: string | null;
    }
  | {
      kind: "task_failed";
      taskId: string;
      projectSlug: string;
      title: string;
      errorText?: string | null;
      waveId?: string | null;
    }
  | {
      kind: "task_blocked";
      taskId: string;
      projectSlug: string;
      title: string;
      question?: string | null;
      waveId?: string | null;
    }
  | {
      kind: "wave_finished";
      waveId: string;
      counts: { done: number; failed: number; cancelled: number; total: number };
    };

export interface CoordinatorWakeControllerOptions {
  getWakeOn: () => ReadonlyArray<HubWakeEvent>;
  getSecrets: () => string[];
  enqueueTurn: (prompt: string, opts?: { reason?: string }) => { ok: boolean; reason?: string };
  /** True when the orchestrator already has an active or queued system wake turn. */
  isHubBusyWithSystemWake?: () => boolean;
  /** Called once per suppression epoch when consecutive autonomous wakes hit the cap. */
  onSuppressed?: (message: string) => void;
  log?: (message: string) => void;
  /** Burst coalescing window in ms; default 5_000. */
  coalesceMs?: number;
  /** Minimum delay between autonomous wakes in ms; default 30_000. */
  cooldownMs?: number;
  /** Maximum consecutive autonomous wakes without human input; default 3. */
  maxConsecutiveWakes?: number;
  /** Clock in ms; default Date.now. */
  nowMs?: () => number;
}

export const DEFAULT_WAKE_COALESCE_MS = 5_000;
export const DEFAULT_WAKE_COOLDOWN_MS = 30_000;
export const DEFAULT_MAX_CONSECUTIVE_WAKES = 3;

const MAX_FIELD_CHARS = 320;
const MAX_EVENTS_PER_PROMPT = 12;

function clampSingleLine(text: string | null | undefined, secrets: string[], max = MAX_FIELD_CHARS): string {
  if (text == null) return "";
  const clean = redactSecrets(text, secrets).replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function eventKey(event: CoordinatorWakeEvent): string {
  switch (event.kind) {
    case "task_done":
      return `task_done:${event.taskId}`;
    case "task_failed":
      return `task_failed:${event.taskId}`;
    case "task_blocked":
      return `task_blocked:${event.taskId}`;
    case "wave_finished":
      return `wave_finished:${event.waveId}`;
  }
}

/** Formats one or more coalesced Kanban events into a concise system-triggered prompt. */
export function formatCoordinatorWakePrompt(
  events: ReadonlyArray<CoordinatorWakeEvent>,
  secrets: string[],
): string {
  const shown = events.slice(0, MAX_EVENTS_PER_PROMPT);
  const bullets = shown.map((ev) => {
    switch (ev.kind) {
      case "task_done": {
        const title = clampSingleLine(ev.title, secrets, 140);
        const summary = clampSingleLine(ev.summary, secrets, MAX_FIELD_CHARS);
        const branch = clampSingleLine(ev.branchName, secrets, 120);
        const pr = clampSingleLine(ev.prUrl, secrets, 200);
        const metaParts: string[] = [redactSecrets(ev.projectSlug, secrets)];
        if (branch) metaParts.push(`branch ${branch}`);
        if (pr) metaParts.push(`PR ${pr}`);
        return `- Task done: ${ev.taskId} (${metaParts.join(", ")}) "${title}"${summary ? ` — summary: ${summary}` : ""}`;
      }
      case "task_failed": {
        const title = clampSingleLine(ev.title, secrets, 140);
        const err = clampSingleLine(ev.errorText, secrets, MAX_FIELD_CHARS);
        const wave = ev.waveId ? ` [wave ${redactSecrets(ev.waveId, secrets)}]` : "";
        return `- Task failed: ${ev.taskId} (${ev.projectSlug}${wave}) "${title}"${err ? ` — error: ${err}` : ""}`;
      }
      case "task_blocked": {
        const title = clampSingleLine(ev.title, secrets, 140);
        const q = clampSingleLine(ev.question, secrets, MAX_FIELD_CHARS);
        const wave = ev.waveId ? ` [wave ${redactSecrets(ev.waveId, secrets)}]` : "";
        return `- Task blocked: ${ev.taskId} (${ev.projectSlug}${wave}) "${title}"${q ? ` — question: ${q}` : ""}`;
      }
      case "wave_finished": {
        const wid = redactSecrets(ev.waveId, secrets);
        return `- Wave finished: ${wid} (${ev.counts.done} done, ${ev.counts.failed} failed, ${ev.counts.cancelled} cancelled, total ${ev.counts.total})`;
      }
    }
  });
  if (events.length > shown.length) {
    bullets.push(`- … (+${events.length - shown.length} more event(s))`);
  }

  return redactSecrets(
    [
      "[System event — autonomous coordinator wake, not a human message]",
      "Background Kanban event(s) require coordinator attention:",
      ...bullets,
      "",
      "Review or diagnose what happened (inspect with `herald task show <id>` or `herald wave show <id>` if needed), summarize concisely for the user, and propose or execute safe next steps.",
      "Follow all hub rules: do not edit repository code directly in chat, do not invent user instructions, and clearly highlight any question or decision that requires human input.",
    ].join("\n"),
    secrets,
  );
}

export class CoordinatorWakeController {
  private readonly coalesceMs: number;
  private readonly cooldownMs: number;
  private readonly maxConsecutiveWakes: number;
  private readonly nowMs: () => number;

  private readonly pending = new Map<string, CoordinatorWakeEvent>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveWakes = 0;
  private lastWakeAtMs: number | null = null;
  private suppressionNotified = false;
  private stopped = false;

  constructor(private readonly opts: CoordinatorWakeControllerOptions) {
    this.coalesceMs = Math.max(0, opts.coalesceMs ?? DEFAULT_WAKE_COALESCE_MS);
    this.cooldownMs = Math.max(0, opts.cooldownMs ?? DEFAULT_WAKE_COOLDOWN_MS);
    this.maxConsecutiveWakes = Math.max(1, opts.maxConsecutiveWakes ?? DEFAULT_MAX_CONSECUTIVE_WAKES);
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  get state(): { consecutiveWakes: number; pendingCount: number; stopped: boolean } {
    return {
      consecutiveWakes: this.consecutiveWakes,
      pendingCount: this.pending.size,
      stopped: this.stopped,
    };
  }

  /**
   * Records a candidate event. Returns `true` if the event was subscribed and
   * buffered for an autonomous coordinator wake; `false` if ignored or capped.
   */
  notify(event: CoordinatorWakeEvent): boolean {
    if (this.stopped) return false;
    const subscribed = this.opts.getWakeOn();
    if (!subscribed.includes(event.kind)) return false;

    // Never wake on individual wave-member completions — wave_finished covers the wave.
    if (event.kind === "task_done" && event.waveId != null && event.waveId.length > 0) {
      return false;
    }

    // Never wake on a wave that ended purely due to cancellation.
    if (
      event.kind === "wave_finished" &&
      event.counts.done === 0 &&
      event.counts.failed === 0 &&
      event.counts.cancelled > 0
    ) {
      return false;
    }

    if (this.consecutiveWakes >= this.maxConsecutiveWakes) {
      if (!this.suppressionNotified) {
        this.suppressionNotified = true;
        const msg = `Autonomous coordinator wake paused after ${this.consecutiveWakes} consecutive wake(s) without human input; send a chat message to resume.`;
        this.opts.log?.(msg);
        try {
          this.opts.onSuppressed?.(msg);
        } catch {
          // Swallowed.
        }
      }
      return false;
    }

    this.pending.set(eventKey(event), event);
    this.armTimer();
    return true;
  }

  /** Resets the anti-loop counter whenever a real human interacts with the hub. */
  onHumanInput(): void {
    this.consecutiveWakes = 0;
    this.suppressionNotified = false;
  }

  /** Permanently stops scheduling and drops any buffered events (daemon shutdown). */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.pending.clear();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private armTimer(minDelayMs?: number): void {
    if (this.stopped || this.timer !== null) return;
    const now = this.nowMs();
    const cooldownRemaining =
      this.lastWakeAtMs === null ? 0 : Math.max(0, this.lastWakeAtMs + this.cooldownMs - now);
    const delayMs = Math.max(minDelayMs ?? this.coalesceMs, cooldownRemaining);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  private flush(): void {
    if (this.stopped || this.pending.size === 0) return;
    if (this.consecutiveWakes >= this.maxConsecutiveWakes) {
      this.pending.clear();
      return;
    }

    // Re-filter against live config in case hot-reload changed hub.wakeOn while buffered.
    const subscribed = new Set(this.opts.getWakeOn());
    const ready: CoordinatorWakeEvent[] = [];
    for (const ev of this.pending.values()) {
      if (subscribed.has(ev.kind)) ready.push(ev);
    }
    if (ready.length === 0) {
      this.pending.clear();
      return;
    }

    // Avoid piling up multiple autonomous wake turns while one is already queued or running.
    if (this.opts.isHubBusyWithSystemWake?.() === true) {
      const retryDelay = Math.max(50, this.coalesceMs);
      this.armTimer(retryDelay);
      return;
    }

    const secrets = this.opts.getSecrets();
    const prompt = formatCoordinatorWakePrompt(ready, secrets);
    const kinds = [...new Set(ready.map((ev) => ev.kind))].join(",");
    this.pending.clear();

    try {
      const res = this.opts.enqueueTurn(prompt, { reason: `wakeOn:${kinds}` });
      if (res.ok) {
        this.consecutiveWakes += 1;
        this.lastWakeAtMs = this.nowMs();
        this.opts.log?.(
          `coordinator wake enqueued (${kinds}; events=${ready.length}; consecutive=${this.consecutiveWakes}/${this.maxConsecutiveWakes})`,
        );
      } else {
        this.opts.log?.(`coordinator wake skipped (${kinds}): ${res.reason ?? "unavailable"}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.log?.(`coordinator wake failed (${kinds}): ${redactSecrets(msg, secrets)}`);
    }
  }
}
