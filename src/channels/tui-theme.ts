// Pure Arctic Slate & Indigo color/theme layer and shared TUI display helpers.
// Zero imports and zero I/O so every TUI module can depend on it safely.

export type ColorDepth = "truecolor" | "256" | "basic16" | "none";

export interface TuiTheme {
  readonly depth: ColorDepth;
  readonly reset: string;
  sky(text: string): string;
  indigo(text: string): string;
  muted(text: string): string;
  border(text: string): string;
  dim(text: string): string;
  text(text: string): string;
  bright(text: string): string;
  success(text: string): string;
  warn(text: string): string;
  error(text: string): string;
  bold(text: string): string;
  userLine(text: string): string;
  wordmarkLine(text: string, rowIndex: number): string;
}

const RESET = "\x1b[0m";

const SYSTEM_NOTICE_PREFIXES = [
  "▶ Task ",
  "⏸ Task ",
  "Task ",
  "Recovered ",
  "Quota exhausted",
  "Turn failed",
  "Gemini Models\t",
  "Claude and GPT models\t",
  "agy usage failed:",
  "agy usage returned no output",
] as const;

/**
 * Detects terminal color capability from environment variables.
 * Injectable `env` keeps unit tests deterministic.
 */
export function detectColorDepth(env: Record<string, string | undefined> = process.env): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR.length > 0) return "none";

  const term = (env.TERM ?? "").toLowerCase();
  if (term === "dumb") return "none";

  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  if (colorTerm.includes("truecolor") || colorTerm.includes("24bit")) return "truecolor";

  const termProgram = env.TERM_PROGRAM ?? "";
  if (term.includes("256color") || term.includes("xterm") || termProgram === "Apple_Terminal") {
    return "256";
  }

  return "basic16";
}

function wrapSgr(open: string, text: string): string {
  if (open.length === 0 || text.length === 0) return text;
  return `${open}${text}${RESET}`;
}

function rgbFg(r: number, g: number, b: number): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function c256Fg(index: number): string {
  return `\x1b[38;5;${index}m`;
}

/** Builds the Arctic Slate & Indigo theme for the given terminal color depth. */
export function createTheme(depth: ColorDepth = detectColorDepth()): TuiTheme {
  if (depth === "none") {
    const id = (text: string): string => text;
    return {
      depth,
      reset: "",
      sky: id,
      indigo: id,
      muted: id,
      border: id,
      dim: id,
      text: id,
      bright: id,
      success: id,
      warn: id,
      error: id,
      bold: id,
      userLine: id,
      wordmarkLine: (text: string) => text,
    };
  }

  const styler = (open: string) => (text: string): string => wrapSgr(open, text);
  const bold = styler("\x1b[1m");
  const dim = styler("\x1b[2m");
  const identity = (text: string): string => text;

  if (depth === "truecolor") {
    const wordmarkStops = [
      rgbFg(56, 189, 248), // #38bdf8 sky
      rgbFg(93, 165, 248), // #5da5f8 mid blend
      rgbFg(129, 140, 248), // #818cf8 indigo
    ] as const;
    return {
      depth,
      reset: RESET,
      sky: styler(rgbFg(56, 189, 248)),
      indigo: styler(rgbFg(129, 140, 248)),
      muted: dim,
      border: dim,
      dim,
      text: identity,
      bright: bold,
      success: styler(rgbFg(34, 197, 94)),
      warn: styler(rgbFg(245, 158, 11)),
      error: styler(rgbFg(239, 68, 68)),
      bold,
      userLine: identity,
      wordmarkLine: (text: string, rowIndex: number): string => {
        const clamped = Math.max(0, Math.min(wordmarkStops.length - 1, Math.floor(rowIndex)));
        return wrapSgr(wordmarkStops[clamped]!, text);
      },
    };
  }

  if (depth === "256") {
    const wordmarkStops = [c256Fg(75), c256Fg(69), c256Fg(105)] as const;
    return {
      depth,
      reset: RESET,
      sky: styler(c256Fg(75)),
      indigo: styler(c256Fg(105)),
      muted: dim,
      border: dim,
      dim,
      text: identity,
      bright: bold,
      success: styler(c256Fg(41)),
      warn: styler(c256Fg(214)),
      error: styler(c256Fg(203)),
      bold,
      userLine: identity,
      wordmarkLine: (text: string, rowIndex: number): string => {
        const clamped = Math.max(0, Math.min(wordmarkStops.length - 1, Math.floor(rowIndex)));
        return wrapSgr(wordmarkStops[clamped]!, text);
      },
    };
  }

  // basic16: native terminal foreground & dim chrome for clean readability on any theme.
  const basicWordmark = ["\x1b[1;36m", "\x1b[1;96m", "\x1b[1;94m"] as const;
  return {
    depth,
    reset: RESET,
    sky: styler("\x1b[36m"),
    indigo: styler("\x1b[94m"),
    muted: dim,
    border: dim,
    dim,
    text: identity,
    bright: bold,
    success: styler("\x1b[32m"),
    warn: styler("\x1b[33m"),
    error: styler("\x1b[31m"),
    bold,
    userLine: identity,
    wordmarkLine: (text: string, rowIndex: number): string => {
      const clamped = Math.max(0, Math.min(basicWordmark.length - 1, Math.floor(rowIndex)));
      return wrapSgr(basicWordmark[clamped]!, text);
    },
  };
}

/**
 * Classifies system/Kanban operational notices (both native `role: "system"`
 * rows and legacy `role: "assistant"` notice rows) so TUI/Web UI render compact
 * strips and `/copy` skips non-reply notices.
 */
export function isSystemNotice(msg: { taskId?: string | null; role?: string; content: string }): boolean {
  if (msg.role === "system") return true;
  if (msg.taskId != null) return true;
  const trimmed = msg.content.trimStart();
  return SYSTEM_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** Formats a duration in milliseconds as `"0.3s"`, `"12.4s"`, `"4m 12s"`, or `"1h 05m"`. */
export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalTenths = Math.round(safeMs / 100);
  if (totalTenths < 600) {
    return `${(totalTenths / 10).toFixed(1)}s`;
  }
  const totalSec = Math.round(totalTenths / 10);
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

/**
 * Shortens model names cleanly when terminal space is tight
 * (e.g., `"gemini-4-hydrogen-low"` -> `"hydrogen-low"`).
 */
export function shortenModelName(model: string, maxLen = 22): string {
  const trimmed = model.trim();
  const safeMax = Math.max(0, Math.floor(maxLen));
  if (safeMax === 0) return "";
  if (trimmed.length === 0) return "default";
  if (trimmed.length <= safeMax) return trimmed;

  let candidate = trimmed;
  const slashIdx = candidate.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < candidate.length - 1) {
    candidate = candidate.slice(slashIdx + 1);
    if (candidate.length <= safeMax) return candidate;
  }

  const withoutFamily = candidate.replace(/^[a-z]+-\d+(?:[.-]\d+)*-/i, "");
  if (withoutFamily.length > 0 && withoutFamily.length < candidate.length) {
    candidate = withoutFamily;
    if (candidate.length <= safeMax) return candidate;
  }

  if (safeMax === 1) return "…";
  return `${candidate.slice(0, safeMax - 1)}…`;
}
