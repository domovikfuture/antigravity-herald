import { afterEach, describe, expect, test } from "bun:test";
import {
  WebhookNotifier,
  formatDiscordWebhookPayload,
  formatSlackWebhookPayload,
} from "../src/channels/webhooks";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

describe("Slack & Discord outgoing webhooks", () => {
  test("formatSlackWebhookPayload redacts secrets, caps length, and includes PR metadata", () => {
    const payload = formatSlackWebhookPayload(
      {
        kind: "done",
        title: "Task t_1 done with SECRET_VAL",
        body: "x".repeat(4000) + " SECRET_VAL",
        projectSlug: "demo",
        taskId: "t_1",
        branchName: "herald/t_1",
        prUrl: "https://github.com/example/repo/pull/7",
      },
      ["SECRET_VAL"],
    );
    const json = JSON.stringify(payload);
    expect(json).not.toContain("SECRET_VAL");
    expect(json).toContain("[REDACTED]");
    expect(json).toContain("https://github.com/example/repo/pull/7");
    const attachment = (payload.attachments as Array<{ color: string; text: string }>)[0]!;
    expect(attachment.color).toBe("#22c55e");
    expect(attachment.text.length).toBeLessThanOrEqual(2800);
  });

  test("formatDiscordWebhookPayload redacts secrets, embeds fields, and sets url on PR", () => {
    const payload = formatDiscordWebhookPayload(
      {
        kind: "failed",
        title: "Failed: SECRET_VAL",
        body: "Boom with SECRET_VAL",
        projectSlug: "demo",
        taskId: "t_2",
        branchName: "herald/t_2",
        prUrl: "https://github.com/example/repo/pull/9",
      },
      ["SECRET_VAL"],
    );
    const json = JSON.stringify(payload);
    expect(json).not.toContain("SECRET_VAL");
    expect(json).toContain("[REDACTED]");
    const embed = (payload.embeds as Array<{ color: number; url: string; fields: unknown[] }>)[0]!;
    expect(embed.color).toBe(0xef4444);
    expect(embed.url).toBe("https://github.com/example/repo/pull/9");
    expect(embed.fields.length).toBe(3);
  });

  test("WebhookNotifier delivers to local HTTP endpoints, filters events, and redacts webhook URL on errors", async () => {
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    const logs: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        received.push({ path: url.pathname, body });
        if (url.pathname === "/fail") {
          return new Response("err", { status: 500 });
        }
        return new Response("ok", { status: 200 });
      },
    });
    servers.push(server);

    const slackUrl = `http://127.0.0.1:${server.port}/slack`;
    const discordUrl = `http://127.0.0.1:${server.port}/discord`;
    const notifier = new WebhookNotifier({
      slackWebhookUrl: slackUrl,
      discordWebhookUrl: discordUrl,
      events: ["done", "failed"],
      secrets: ["tok_abc"],
      log: (m) => logs.push(m),
    });

    // Filtered out event sends nothing.
    await notifier.notify({ kind: "approval", title: "Approve", body: "cmd" });
    expect(received).toHaveLength(0);

    // Allowed event hits both endpoints with redacted body.
    await notifier.notify({ kind: "done", title: "Done", body: "ok tok_abc", taskId: "t_1" });
    expect(received.map((r) => r.path).sort()).toEqual(["/discord", "/slack"]);
    expect(JSON.stringify(received)).not.toContain("tok_abc");

    // HTTP 500 logs warning without throwing or leaking URL.
    const failUrl = `http://127.0.0.1:${server.port}/fail`;
    notifier.updateConfig({
      slackWebhookUrl: failUrl,
      discordWebhookUrl: undefined,
      events: ["failed"],
      secrets: [],
    });
    await notifier.notify({ kind: "failed", title: "Oops", body: `leaked ${failUrl}` });
    expect(logs.some((l) => l.includes("HTTP 500"))).toBe(true);
    expect(logs.join("\n")).not.toContain(failUrl);

    // Network error never throws.
    const deadNotifier = new WebhookNotifier({
      slackWebhookUrl: "http://127.0.0.1:1/dead",
      events: ["failed"],
      secrets: [],
      fetchImpl: async () => {
        throw new Error("connection refused http://127.0.0.1:1/dead");
      },
      log: (m) => logs.push(m),
    });
    await expect(
      deadNotifier.notify({ kind: "failed", title: "Net", body: "err" }),
    ).resolves.toBeUndefined();
    expect(logs.join("\n")).not.toContain("http://127.0.0.1:1/dead");
  });
});
