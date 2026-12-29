// macOS native desktop notifications for Herald approvals, blocks, completions,
// and failures. Uses `osascript` with `on run argv` so untrusted task titles
// and summaries are passed solely as arguments (never interpolated into
// AppleScript source). Fails silently on non-macOS platforms or when disabled.

export interface DesktopNotifyOptions {
  subtitle?: string;
  sound?: boolean;
  platform?: NodeJS.Platform;
  spawn?: typeof Bun.spawn;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_DEDUP_MS = 15_000;
const MAX_TITLE_CHARS = 80;
const MAX_BODY_CHARS = 200;

function sanitizeText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Sends a native macOS desktop notification via `osascript` using argv binding.
 * Returns `true` when osascript exited cleanly with code 0, `false` otherwise.
 */
export async function sendDesktopNotification(
  title: string,
  body: string,
  opts?: DesktopNotifyOptions,
): Promise<boolean> {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "darwin") return false;
  if (opts?.spawn === undefined && process.env.HERALD_DISABLE_DESKTOP_NOTIFY === "1") {
    return false;
  }

  const safeTitle = sanitizeText(title, MAX_TITLE_CHARS) || "Herald";
  const safeBody = sanitizeText(body, MAX_BODY_CHARS);
  if (safeBody.length === 0) return false;

  const subtitle = opts?.subtitle ? sanitizeText(opts.subtitle, MAX_TITLE_CHARS) : "";
  const scriptLines = [
    "on run argv",
    subtitle.length > 0
      ? `display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)${opts?.sound ? ' sound name "default"' : ""}`
      : `display notification (item 1 of argv) with title (item 2 of argv)${opts?.sound ? ' sound name "default"' : ""}`,
    "end run",
  ];
  const args = [
    "osascript",
    ...scriptLines.flatMap((line) => ["-e", line]),
    "--",
    safeBody,
    safeTitle,
    ...(subtitle.length > 0 ? [subtitle] : []),
  ];

  const spawnFn = opts?.spawn ?? Bun.spawn;
  const timeoutMs = Math.max(100, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const proc = spawnFn(args, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const exited = await Promise.race([
      proc.exited,
      new Promise<number>((resolve) => {
        timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // Process already exited.
          }
          resolve(-1);
        }, timeoutMs);
      }),
    ]);
    return exited === 0;
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export interface DesktopNotifierOptions {
  isEnabled: () => boolean;
  dedupMs?: number;
  nowMs?: () => number;
  send?: (title: string, body: string, opts?: DesktopNotifyOptions) => Promise<boolean>;
}

/**
 * Rate-limited / deduplicating wrapper around `sendDesktopNotification`.
 * Suppresses duplicate notifications sharing the same `dedupKey` within `dedupMs`.
 */
export class DesktopNotifier {
  private readonly isEnabled: () => boolean;
  private readonly dedupMs: number;
  private readonly nowMs: () => number;
  private readonly send: (title: string, body: string, opts?: DesktopNotifyOptions) => Promise<boolean>;
  private readonly lastSentAt = new Map<string, number>();

  constructor(opts: DesktopNotifierOptions) {
    this.isEnabled = opts.isEnabled;
    this.dedupMs = opts.dedupMs ?? DEFAULT_DEDUP_MS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.send = opts.send ?? sendDesktopNotification;
  }

  async notify(dedupKey: string, title: string, body: string, opts?: DesktopNotifyOptions): Promise<boolean> {
    try {
      if (!this.isEnabled()) return false;
      const now = this.nowMs();
      const prev = this.lastSentAt.get(dedupKey);
      if (prev !== undefined && now - prev < this.dedupMs) {
        return false;
      }
      this.lastSentAt.set(dedupKey, now);
      if (this.lastSentAt.size > 200) {
        const cutoff = now - this.dedupMs;
        for (const [k, ts] of this.lastSentAt) {
          if (ts < cutoff) this.lastSentAt.delete(k);
        }
      }
      return await this.send(title, body, opts);
    } catch {
      return false;
    }
  }
}
