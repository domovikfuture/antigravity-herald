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
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

export class WebhookNotifier {
  private slackWebhookUrl: string | undefined;
  private discordWebhookUrl: string | undefined;
  private events: Set<WebhookEventKind>;
  private secrets: string[];
  private readonly fetchImpl: WebhookFetchFn;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;

  constructor(opts: WebhookNotifierOptions) {
    this.slackWebhookUrl = opts.slackWebhookUrl?.trim() || undefined;
    this.discordWebhookUrl = opts.discordWebhookUrl?.trim() || undefined;
    this.events = new Set(opts.events);
    this.secrets = this.buildSecrets(opts.secrets);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log ?? (() => {});
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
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
    this.slackWebhookUrl = opts.slackWebhookUrl?.trim() || undefined;
    this.discordWebhookUrl = opts.discordWebhookUrl?.trim() || undefined;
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

  private async postJson(
    target: "slack" | "discord",
    url: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        this.log(
          redactSecrets(`${target} webhook delivery failed (HTTP ${res.status})`, this.secrets),
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(redactSecrets(`${target} webhook delivery error: ${msg}`, this.secrets));
    } finally {
      clearTimeout(timer);
    }
  }
}
