import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BACKUP_FORMAT_VERSION, exportHeraldBackup, restoreHeraldBackup } from "../src/backup";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

describe("herald backup & restore", () => {
  test("exports portable files, scrubs inline webhooks and .env secrets, excludes sensitive/state files and symlinks", () => {
    const src = makeTempDir("herald-bk-src-");
    const external = makeTempDir("herald-bk-ext-");
    try {
      mkdirSync(path.join(src, "projects", "demo"), { recursive: true });
      mkdirSync(path.join(src, "skills", "lint-helper"), { recursive: true });
      mkdirSync(path.join(src, "workflows"), { recursive: true });
      mkdirSync(path.join(src, "hooks"), { recursive: true });
      mkdirSync(path.join(src, "logs"), { recursive: true });
      mkdirSync(path.join(src, "media"), { recursive: true });
      mkdirSync(path.join(src, "skills", "node_modules", "pkg"), { recursive: true });

      const envSecret = "super-secret-bot-token-123456";
      const slackUrl = "https://hooks.slack.com/services/T000/B000/SECRET1";
      const discordUrl = "https://discord.com/api/webhooks/123456/SECRET2";

      writeFileSync(path.join(src, ".env"), `TELEGRAM_BOT_TOKEN=${envSecret}\n`);
      writeFileSync(path.join(src, "daemon.token"), "local-daemon-token-xyz\n");
      writeFileSync(path.join(src, "hub.db"), "sqlite-binary-stub");
      writeFileSync(path.join(src, "hub.db-wal"), "wal-stub");
      writeFileSync(path.join(src, "logs", "daemon.log"), "secret log");
      writeFileSync(path.join(src, "media", "img.png"), "png-stub");
      writeFileSync(
        path.join(src, "config.json"),
        JSON.stringify(
          {
            profile: "my-work",
            notifications: {
              desktop: true,
              slackWebhookUrl: slackUrl,
              discordWebhookUrl: discordUrl,
            },
            models: { hub: `model-with-${envSecret}` },
          },
          null,
          2,
        ),
      );
      writeFileSync(path.join(src, "soul.md"), "# Soul\n");
      writeFileSync(path.join(src, "user.md"), "# User\n");
      writeFileSync(path.join(src, "memory.md"), "# Memory\n");
      writeFileSync(path.join(src, "projects", "demo", "memory.md"), "# Demo facts\n");
      writeFileSync(path.join(src, "skills", "lint-helper", "SKILL.md"), "# Skill\n");
      writeFileSync(path.join(src, "skills", "node_modules", "pkg", "index.js"), "ignored");
      writeFileSync(path.join(src, "workflows", "review.md"), "# Review\n");
      writeFileSync(path.join(src, "hooks", "post.sh"), "#!/bin/sh\necho ok\n");
      writeFileSync(path.join(src, "hooks", "blob.bin"), Buffer.from([0, 1, 2, 3]));
      writeFileSync(path.join(external, "outside.md"), "do not follow symlink");
      symlinkSync(path.join(external, "outside.md"), path.join(src, "skills", "link.md"));

      const bundle = exportHeraldBackup(src);
      expect(bundle.formatVersion).toBe(BACKUP_FORMAT_VERSION);
      expect(bundle.profile).toBe("my-work");
      expect(bundle.redactedFields).toEqual([
        "config.json:notifications.discordWebhookUrl",
        "config.json:notifications.slackWebhookUrl",
      ]);

      const serialized = JSON.stringify(bundle);
      expect(serialized).not.toContain(envSecret);
      expect(serialized).not.toContain(slackUrl);
      expect(serialized).not.toContain(discordUrl);
      expect(serialized).not.toContain("local-daemon-token-xyz");

      const keys = Object.keys(bundle.files);
      expect(keys).toEqual([
        "config.json",
        "hooks/post.sh",
        "memory.md",
        "projects/demo/memory.md",
        "skills/lint-helper/SKILL.md",
        "soul.md",
        "user.md",
        "workflows/review.md",
      ]);

      // Round-trip restore into fresh home dir
      const dst = makeTempDir("herald-bk-dst-");
      try {
        const dry = restoreHeraldBackup(dst, bundle, { dryRun: true });
        expect(dry.ok).toBe(true);
        if (dry.ok && dry.dryRun) {
          expect(dry.wouldCreate).toEqual(keys);
          expect(dry.wouldOverwrite).toEqual([]);
        }
        expect(existsSync(path.join(dst, "config.json"))).toBe(false);

        const res = restoreHeraldBackup(dst, bundle);
        expect(res.ok).toBe(true);
        expect(readFileSync(path.join(dst, "soul.md"), "utf8")).toBe("# Soul\n");
        expect(readFileSync(path.join(dst, "projects", "demo", "memory.md"), "utf8")).toBe("# Demo facts\n");

        // Conflict refusal without --force
        const conflict = restoreHeraldBackup(dst, bundle);
        expect(conflict.ok).toBe(false);
        if (!conflict.ok) {
          expect(conflict.conflicts).toEqual(keys);
        }

        // Overwrite succeeds with --force
        const forced = restoreHeraldBackup(dst, bundle, { force: true });
        expect(forced.ok).toBe(true);
        if (forced.ok && !forced.dryRun) {
          expect(forced.overwritten).toEqual(keys);
        }
      } finally {
        rmSync(dst, { recursive: true, force: true });
      }
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });

  test("rejects tampered SHA-256 and unsafe/forbidden paths without writing anything", () => {
    const src = makeTempDir("herald-bk-bad-src-");
    const dst = makeTempDir("herald-bk-bad-dst-");
    try {
      writeFileSync(path.join(src, "soul.md"), "# Original\n");
      const bundle = exportHeraldBackup(src);

      const tampered = structuredClone(bundle);
      tampered.files["soul.md"]!.content = "# Tampered\n";
      const tRes = restoreHeraldBackup(dst, tampered);
      expect(tRes.ok).toBe(false);
      expect(existsSync(path.join(dst, "soul.md"))).toBe(false);

      const traversal = structuredClone(bundle);
      traversal.files["../escape.md"] = { content: "x", sha256: bundle.files["soul.md"]!.sha256 };
      const pRes = restoreHeraldBackup(dst, traversal);
      expect(pRes.ok).toBe(false);

      const forbidden = structuredClone(bundle);
      forbidden.files[".env"] = { content: "A=B", sha256: "abc" };
      const fRes = restoreHeraldBackup(dst, forbidden);
      expect(fRes.ok).toBe(false);
      expect(existsSync(path.join(dst, ".env"))).toBe(false);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });
});
