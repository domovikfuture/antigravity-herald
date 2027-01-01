// Optional outgoing webhook notifications for Slack and Discord incoming
// webhooks. Payloads pass through redactSecrets and never throw or leak
// configured webhook URLs into logs.

import type { WebhookEventKind } from "../config";
import { redactSecrets } from "../redact";

export interface WebhookNotificationEvent {
  kind: WebhookEventKind;
  title: string;
  body: string;
  projectSlug?: string;
  taskId?: string;
  branchName?: string | null;
  prUrl?: string | null;
}

const SLACK_COLORS: Record<WebhookEventKind, string> = {
  done: "#22c55e",
  failed: "#ef4444",
  blocked: "#f59e0b",
  approval: "#eab308",
  wave: "#3b82f6",
};

const DISCORD_COLORS: Record<WebhookEventKind, number> = {
  done: 0x22c55e,
  failed: 0xef4444,
  blocked: 0xf59e0b,
  approval: 0xeab308,
  wave: 0x3b82f6,
};

function clamp(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, Math.max(1, max - 1))}…`;
}

export function formatSlackWebhookPayload(
  event: WebhookNotificationEvent,
  secrets: string[],
): Record<string, unknown> {
  const safeTitle = clamp(redactSecrets(event.title, secrets), 200);
  const safeBody = clamp(redactSecrets(event.body, secrets), 2800);
  const safePrUrl =
    typeof event.prUrl === "string" && /^https?:\/\//i.test(event.prUrl.trim())
      ? event.prUrl.trim()
      : null;

  const fields: Array<{ title: string; value: string; short: boolean }> = [];
  if (event.projectSlug) {
    fields.push({ title: "Project", value: redactSecrets(event.projectSlug, secrets), short: true });
  }
  if (event.taskId) {
    fields.push({ title: "Task", value: redactSecrets(event.taskId, secrets), short: true });
  }
  if (event.branchName) {
    fields.push({ title: "Branch", value: redactSecrets(event.branchName, secrets), short: true });
  }
  if (safePrUrl) {
    fields.push({ title: "PR", value: safePrUrl, short: false });
  }

  return {
    text: safeTitle,
    attachments: [
      {
        color: SLACK_COLORS[event.kind],
        title: safeTitle,
        text: safeBody,
        ...(safePrUrl ? { title_link: safePrUrl } : {}),
        ...(fields.length > 0 ? { fields } : {}),
      },
    ],
  };
}

export function formatDiscordWebhookPayload(
  event: WebhookNotificationEvent,
  secrets: string[],
): Record<string, unknown> {
  const safeTitle = clamp(redactSecrets(event.title, secrets), 256);
  const safeBody = clamp(redactSecrets(event.body, secrets), 3800);
  const safePrUrl =
    typeof event.prUrl === "string" && /^https?:\/\//i.test(event.prUrl.trim())
      ? event.prUrl.trim()
      : null;

  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (event.projectSlug) {
    fields.push({ name: "Project", value: clamp(redactSecrets(event.projectSlug, secrets), 1024), inline: true });
  }
  if (event.taskId) {
    fields.push({ name: "Task", value: clamp(redactSecrets(event.taskId, secrets), 1024), inline: true });
  }
  if (event.branchName) {
    fields.push({ name: "Branch", value: clamp(redactSecrets(event.branchName, secrets), 1024), inline: true });
  }

  return {
    embeds: [
      {
        title: safeTitle,
        description: safeBody,
        color: DISCORD_COLORS[event.kind],
        ...(safePrUrl ? { url: safePrUrl } : {}),
        ...(fields.length > 0 ? { fields } : {}),
      },
    ],
  };
}

export type WebhookFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface WebhookNotifierOptions {
  slackWebhookUrl?: string;
  discordWebhookUrl?: string;
  events: ReadonlyArray<WebhookEventKind>;
  secrets: string[];
  fetchImpl?: WebhookFetchFn;
  log?: (message: string) => void;
  timeoutMs?: number;
  /** Clock in Unix ms for deterministic testing; default Date.now. */
  nowMs?: () => number;
  /** Initial exponential backoff after the first failure; default 30_000 ms. */
  initialBackoffMs?: number;
  /** Maximum exponential backoff delay; default 30 * 60_000 ms (30m). */
  maxBackoffMs?: number;
  /** Minimum interval between repeated failure summaries for the same error; default 15 * 60_000 ms. */
  summaryIntervalMs?: number;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_INITIAL_BACKOFF_MS = 30_000;
const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
const DEFAULT_SUMMARY_INTERVAL_MS = 15 * 60_000;

type WebhookTarget = "slack" | "discord";

interface TargetBackoffState {
  url: string;
  consecutiveFailures: number;
  nextAttemptAtMs: number;
  suppressedCount: number;
  totalSuppressed: number;
  lastError: string;
  lastLoggedAtMs: number;
  probing: boolean;
}

function formatBackoffDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

export class WebhookNotifier {
  private slackWebhookUrl: string | undefined;
  private discordWebhookUrl: string | undefined;
  private events: Set<WebhookEventKind>;
  private secrets: string[];
  private readonly fetchImpl: WebhookFetchFn;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly summaryIntervalMs: number;
  private readonly backoff = new Map<WebhookTarget, TargetBackoffState>();

  constructor(opts: WebhookNotifierOptions) {
    this.slackWebhookUrl = opts.slackWebhookUrl?.trim() || undefined;
    this.discordWebhookUrl = opts.discordWebhookUrl?.trim() || undefined;
    this.events = new Set(opts.events);
    this.secrets = this.buildSecrets(opts.secrets);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log ?? (() => {});
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.initialBackoffMs = Math.max(1, opts.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.summaryIntervalMs = Math.max(1, opts.summaryIntervalMs ?? DEFAULT_SUMMARY_INTERVAL_MS);
  }

  private buildSecrets(extra: string[]): string[] {
    const out = new Set(extra.filter((s) => s.length > 0));
    if (this.slackWebhookUrl) out.add(this.slackWebhookUrl);
    if (this.discordWebhookUrl) out.add(this.discordWebhookUrl);
    return [...out];
  }

  get enabled(): boolean {
    return this.slackWebhookUrl !== undefined || this.discordWebhookUrl !== undefined;
  }

  updateConfig(opts: {
    slackWebhookUrl?: string;
    discordWebhookUrl?: string;
    events: ReadonlyArray<WebhookEventKind>;
    secrets: string[];
  }): void {
    const prevSlack = this.slackWebhookUrl;
    const prevDiscord = this.discordWebhookUrl;
    this.slackWebhookUrl = opts.slackWebhookUrl?.trim() || undefined;
    this.discordWebhookUrl = opts.discordWebhookUrl?.trim() || undefined;
    if (this.slackWebhookUrl !== prevSlack) this.backoff.delete("slack");
    if (this.discordWebhookUrl !== prevDiscord) this.backoff.delete("discord");
    this.events = new Set(opts.events);
    this.secrets = this.buildSecrets(opts.secrets);
  }

  async notify(event: WebhookNotificationEvent): Promise<void> {
    if (!this.enabled || !this.events.has(event.kind)) return;
    const tasks: Promise<void>[] = [];
    if (this.slackWebhookUrl) {
      tasks.push(
        this.postJson("slack", this.slackWebhookUrl, formatSlackWebhookPayload(event, this.secrets)),
      );
    }
    if (this.discordWebhookUrl) {
      tasks.push(
        this.postJson("discord", this.discordWebhookUrl, formatDiscordWebhookPayload(event, this.secrets)),
      );
    }
    await Promise.allSettled(tasks);
  }

  /** Sends a test message to every configured webhook regardless of `webhookEvents` filtering. */
  async sendTest(
    projectSlug?: string,
  ): Promise<{ ok: true; sent: Array<"slack" | "discord"> } | { ok: false; error: string }> {
    this.backoff.clear();
    if (!this.enabled) {
      return { ok: false, error: "No Slack or Discord webhook URL configured." };
    }
    const event: WebhookNotificationEvent = {
      kind: "done",
      title: "Herald webhook test",
      body: "Test notification sent from Herald Settings.",
      ...(projectSlug ? { projectSlug } : {}),
    };
    const sent: Array<"slack" | "discord"> = [];
    const errors: string[] = [];
    const attempt = async (target: "slack" | "discord", url: string, payload: Record<string, unknown>) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (res.ok) {
          sent.push(target);
        } else {
          errors.push(`${target} returned HTTP ${res.status}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(redactSecrets(`${target} error: ${msg}`, this.secrets));
      } finally {
        clearTimeout(timer);
      }
    };
    const jobs: Promise<void>[] = [];
    if (this.slackWebhookUrl) {
      jobs.push(attempt("slack", this.slackWebhookUrl, formatSlackWebhookPayload(event, this.secrets)));
    }
    if (this.discordWebhookUrl) {
      jobs.push(attempt("discord", this.discordWebhookUrl, formatDiscordWebhookPayload(event, this.secrets)));
    }
    await Promise.allSettled(jobs);
    if (sent.length === 0) {
      return { ok: false, error: errors.join("; ") || "Webhook delivery failed." };
    }
    return { ok: true, sent };
  }

  private recordFailure(
    target: WebhookTarget,
    url: string,
    errorDetail: string,
    fullMessage: string,
  ): void {
    const prev = this.backoff.get(target);
    const sameTarget = prev !== undefined && prev.url === url;
    const consecutiveFailures = (sameTarget ? prev.consecutiveFailures : 0) + 1;
    const delayMs = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * 2 ** (consecutiveFailures - 1),
    );
    const now = this.nowMs();
    const delayLabel = formatBackoffDuration(delayMs);

    if (!sameTarget) {
      this.log(redactSecrets(`${fullMessage} (backing off for ${delayLabel})`, this.secrets));
      this.backoff.set(target, {
        url,
        consecutiveFailures,
        nextAttemptAtMs: now + delayMs,
        suppressedCount: 0,
        totalSuppressed: 0,
        lastError: errorDetail,
        lastLoggedAtMs: now,
        probing: false,
      });
      return;
    }

    const errorChanged = prev.lastError !== errorDetail;
    const dueForSummary = now - prev.lastLoggedAtMs >= this.summaryIntervalMs;
    if (errorChanged || dueForSummary) {
      const suppressedPart = prev.suppressedCount > 0 ? `, ${prev.suppressedCount} suppressed` : "";
      this.log(
        redactSecrets(
          `${fullMessage} (${consecutiveFailures} consecutive failures${suppressedPart}; backing off for ${delayLabel})`,
          this.secrets,
        ),
      );
      this.backoff.set(target, {
        url,
        consecutiveFailures,
        nextAttemptAtMs: now + delayMs,
        suppressedCount: 0,
        totalSuppressed: prev.totalSuppressed,
        lastError: errorDetail,
        lastLoggedAtMs: now,
        probing: false,
      });
      return;
    }

    this.backoff.set(target, {
      ...prev,
      consecutiveFailures,
      nextAttemptAtMs: now + delayMs,
      probing: false,
    });
  }

  private recordRecovery(target: WebhookTarget, url: string): void {
    const prev = this.backoff.get(target);
    if (prev === undefined) return;
    this.backoff.delete(target);
    if (prev.url !== url || prev.consecutiveFailures <= 0) return;
    const suppressedPart =
      prev.totalSuppressed > 0 ? ` (${prev.totalSuppressed} event(s) suppressed)` : "";
    this.log(
      redactSecrets(
        `${target} webhook recovered after ${prev.consecutiveFailures} failure(s)${suppressedPart}`,
        this.secrets,
      ),
    );
  }

  private async postJson(
    target: WebhookTarget,
    url: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    let state = this.backoff.get(target);
    if (state !== undefined && state.url !== url) {
      this.backoff.delete(target);
      state = undefined;
    }
    const now = this.nowMs();
    if (state !== undefined && (state.probing || now < state.nextAttemptAtMs)) {
      state.suppressedCount += 1;
      state.totalSuppressed += 1;
      if (now - state.lastLoggedAtMs >= this.summaryIntervalMs) {
        this.log(
          redactSecrets(
            `${target} webhook still failing (${state.consecutiveFailures} consecutive failure(s), ${state.suppressedCount} event(s) suppressed; last: ${state.lastError})`,
            this.secrets,
          ),
        );
        state.suppressedCount = 0;
        state.lastLoggedAtMs = now;
      }
      return;
    }

    if (state !== undefined) state.probing = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let settled = false;
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (res.ok) {
        settled = true;
        this.recordRecovery(target, url);
      } else {
        settled = true;
        this.recordFailure(
          target,
          url,
          `HTTP ${res.status}`,
          `${target} webhook delivery failed (HTTP ${res.status})`,
        );
      }
    } catch (err) {
      settled = true;
      const msg = err instanceof Error ? err.message : String(err);
      this.recordFailure(target, url, msg, `${target} webhook delivery error: ${msg}`);
    } finally {
      clearTimeout(timer);
      if (!settled && state !== undefined) state.probing = false;
    }
  }
}
