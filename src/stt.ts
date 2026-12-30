// Shared local Speech-to-Text (STT) engine and TUI recorder helpers (v0.9.1).
//
// Used by Telegram voice notes, Web UI microphone recording, and TUI Ctrl+R /
// /voice. Never invokes a shell (`spawn(cmd[0], cmd.slice(1))`, argv-safe),
// always runs with `buildSafeAcpEnv()` so hub secrets never leak, and redacts
// secrets from all returned diagnostics.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildSafeAcpEnv } from "./acp/env";
import type { VoiceConfig } from "./config";
import { locateOnPath } from "./doctor";
import { redactSecrets } from "./redact";
import { errorMessage } from "./util";

export interface SttBackendInfo {
  kind: "custom" | "mlx_whisper" | "whisper-cli" | "whisper";
  binary: string;
  modelPath?: string;
}

export interface VoiceStatusInfo {
  enabled: boolean;
  available: boolean;
  backend: string | null;
  autoSend: boolean;
  hint?: string;
}

export interface TuiRecorderSpec {
  kind: "custom" | "rec" | "sox" | "ffmpeg";
  command: string[];
}

export interface SttCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SttCommandRunner = (
  cmd: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
) => Promise<SttCommandResult>;

const DEFAULT_STT_TIMEOUT_MS = 300_000;
/** Optional decoder prompt that preserves English technical terms and natural question punctuation. */
export const DEFAULT_BILINGUAL_TECH_PROMPT =
  "Mixed-language technical speech. Keep English words, acronyms, shortcuts, and identifiers in English (e.g. Herald, Git, PR, API, npm, Ctrl+R, Shift+Enter, TypeScript). Preserve natural punctuation and question marks for questions: Are the tests passing? Is the PR ready?";
/** Russian-lead bilingual decoder prompt so auto-detect keeps Russian in Cyrillic while preserving English terms and question punctuation. */
export const DEFAULT_RU_BILINGUAL_TECH_PROMPT =
  "Смешанная русско-английская техническая речь. Английские слова, термины и названия пиши латиницей: Herald, Git, PR, pull request, GitHub, API, npm, Ctrl+R, Shift+Enter, iTerm2, TypeScript. Сохраняй естественную пунктуацию и ставь вопросительный знак в вопросах: тесты проходят? PR готов?";

/** Selects a default bilingual decoder prompt matching the configured language or runtime locale. */
export function defaultBilingualPromptForLanguage(
  language?: string | null,
  env?: Record<string, string | undefined>,
): string {
  const norm = language?.trim().toLowerCase() ?? "";
  if (norm === "ru") return DEFAULT_RU_BILINGUAL_TECH_PROMPT;
  if (norm === "" || norm === "auto") {
    const e = env ?? (process.env as Record<string, string | undefined>);
    const locale = (e.LC_ALL || e.LC_MESSAGES || e.LANG || "").trim().toLowerCase();
    if (locale.startsWith("ru")) return DEFAULT_RU_BILINGUAL_TECH_PROMPT;
  }
  return DEFAULT_BILINGUAL_TECH_PROMPT;
}
/** Returns a platform-aware install hint for missing local STT backends. */
export function getVoiceInstallHint(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "darwin" && arch === "arm64") {
    return "Run `uv tool install mlx-whisper` (or `pipx install mlx-whisper`) for fast Apple Silicon transcription, install `whisper-cpp` (with a ggml-*.bin model), or configure `voice.command` in config.json.";
  }
  if (platform === "darwin") {
    return "Install `whisper-cpp` (with a ggml-*.bin model) or `pipx install openai-whisper`, or configure `voice.command` in config.json.";
  }
  return "Install `whisper-cpp` (with a ggml-*.bin model) or `openai-whisper`, or configure `voice.command` in config.json.";
}

/** Returns a platform-aware install hint for missing CLI microphone recorders. */
export function getRecorderInstallHint(platform: string = process.platform): string {
  if (platform === "darwin") {
    return "Install `ffmpeg` (`brew install ffmpeg`) or `sox` (`brew install sox`), or set `voice.recordCommand` in config.json.";
  }
  return "Install `ffmpeg` or `sox`, or set `voice.recordCommand` in config.json.";
}

function defaultFindWhisperModel(
  homeDir: string | undefined,
  env: Record<string, string | undefined>,
): string | null {
  const fromEnv = env.WHISPER_MODEL?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const searchDirs: string[] = [];
  if (homeDir) searchDirs.push(path.join(homeDir, "models"));
  searchDirs.push(
    "/opt/homebrew/share/whisper-cpp",
    "/usr/local/share/whisper-cpp",
    path.join(env.HOME ?? "", ".cache", "whisper-cpp"),
  );
  for (const dir of searchDirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir);
      const bin = entries.find((f) => f.endsWith(".bin") && !f.startsWith("."));
      if (bin) return path.join(dir, bin);
    } catch {
      // Unreadable dir skipped.
    }
  }
  return null;
}

/** Detects the best available local STT backend (never runs a shell). */
export function detectSttBackend(
  voice: VoiceConfig,
  opts?: {
    homeDir?: string;
    env?: Record<string, string | undefined>;
    locateBin?: (name: string) => string | null;
    findWhisperModel?: () => string | null;
  },
): SttBackendInfo | null {
  if (!voice.enabled) return null;
  const env = opts?.env ?? (process.env as Record<string, string | undefined>);
  const locate = opts?.locateBin ?? ((name: string) => locateOnPath(name, env));

  if (voice.command && voice.command.length > 0) {
    return { kind: "custom", binary: voice.command[0]! };
  }

  const mlx = locate("mlx_whisper");
  if (mlx) return { kind: "mlx_whisper", binary: mlx };

  const whisperCli = locate("whisper-cli") ?? locate("whisper-cpp");
  if (whisperCli) {
    const modelPath = opts?.findWhisperModel
      ? opts.findWhisperModel()
      : defaultFindWhisperModel(opts?.homeDir, env);
    if (modelPath) return { kind: "whisper-cli", binary: whisperCli, modelPath };
  }

  const whisper = locate("whisper");
  if (whisper) return { kind: "whisper", binary: whisper };

  return null;
}

/** Returns user-facing voice readiness status for Web UI & CLI. */
export function getVoiceStatus(
  voice: VoiceConfig,
  opts?: {
    homeDir?: string;
    env?: Record<string, string | undefined>;
    platform?: string;
    arch?: string;
    locateBin?: (name: string) => string | null;
    findWhisperModel?: () => string | null;
  },
): VoiceStatusInfo {
  if (!voice.enabled) {
    return {
      enabled: false,
      available: false,
      backend: null,
      autoSend: voice.autoSend,
      hint: "Voice input is disabled in config.json (`voice.enabled: false`).",
    };
  }
  const backend = detectSttBackend(voice, opts);
  if (!backend) {
    return {
      enabled: true,
      available: false,
      backend: null,
      autoSend: voice.autoSend,
      hint: getVoiceInstallHint(opts?.platform ?? process.platform, opts?.arch ?? process.arch),
    };
  }
  return {
    enabled: true,
    available: true,
    backend: backend.kind,
    autoSend: voice.autoSend,
  };
}

async function defaultRunCommand(
  cmd: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
): Promise<SttCommandResult> {
  return await new Promise<SttCommandResult>((resolve) => {
    let settled = false;
    const finish = (result: SttCommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const child = spawn(cmd[0]!, cmd.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const killTree = (): void => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Already exited.
      }
    };

    const onAbort = (): void => {
      killTree();
      finish({ exitCode: 130, stdout, stderr: `${stderr}\naborted` });
    };

    const timer = setTimeout(() => {
      killTree();
      finish({ exitCode: 124, stdout, stderr: `${stderr}\ntimed out` });
    }, opts.timeoutMs);

    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      finish({ exitCode: 127, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      finish({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\]/g, "")
    .replace(/^\s*\[(BLANK_AUDIO|MUSIC|APPLAUSE|SILENCE)\]\s*$/gim, "")
    .replace(/\s+/g, " ")
    .trim();
}

function readTxtOutputIfPresent(outDir: string, baseStem: string): string | null {
  const txtPath = path.join(outDir, `${baseStem}.txt`);
  if (!existsSync(txtPath)) return null;
  try {
    return readFileSync(txtPath, "utf8");
  } catch {
    return null;
  }
}

/** Transcribes a local audio file using the detected STT backend (argv-safe, no shell). */
export async function transcribeAudioFile(
  filePath: string,
  opts: {
    voice: VoiceConfig;
    homeDir?: string;
    env?: Record<string, string | undefined>;
    secrets?: string[];
    signal?: AbortSignal;
    locateBin?: (name: string) => string | null;
    findWhisperModel?: () => string | null;
    runCommand?: SttCommandRunner;
  },
): Promise<{ ok: true; text: string; backend: string } | { ok: false; error: string; hint?: string }> {
  const { voice } = opts;
  const secrets = opts.secrets ?? [];
  const redact = (s: string): string => redactSecrets(s, secrets);
  if (!voice.enabled) {
    return { ok: false, error: "Voice input is disabled in config.json." };
  }

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { ok: false, error: "Audio file does not exist or cannot be read." };
  }
  if (!st.isFile() || st.size === 0) {
    return { ok: false, error: "Audio file is empty or not a regular file." };
  }
  if (st.size > voice.maxBytes) {
    return {
      ok: false,
      error: `Audio file exceeds voice.maxBytes (${st.size} > ${voice.maxBytes}).`,
    };
  }

  const rawEnv = opts.env ?? (process.env as Record<string, string | undefined>);
  const locate = opts.locateBin ?? ((name: string) => locateOnPath(name, rawEnv));
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const backend = detectSttBackend(voice, {
    homeDir: opts.homeDir,
    env: rawEnv,
    locateBin: locate,
    findWhisperModel: opts.findWhisperModel,
  });
  if (!backend) {
    return {
      ok: false,
      error: "No local speech-to-text backend found.",
      hint: getVoiceInstallHint(),
    };
  }

  const safeEnv = buildSafeAcpEnv();
  const tempWorkDir = mkdtempSync(path.join(tmpdir(), "herald-stt-"));
  try {
    let inputPath = filePath;
    if (backend.kind === "whisper-cli" && path.extname(filePath).toLowerCase() !== ".wav") {
      const ffmpeg = locate("ffmpeg");
      if (!ffmpeg) {
        return {
          ok: false,
          error: "whisper-cli requires WAV input and `ffmpeg` was not found to transcode.",
          hint: "Install `ffmpeg` or use `mlx-whisper`.",
        };
      }
      const wavPath = path.join(tempWorkDir, "input.wav");
      const conv = await runCommand(
        [ffmpeg, "-y", "-i", filePath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
        { env: safeEnv, timeoutMs: 60_000, signal: opts.signal },
      );
      if (conv.exitCode !== 0 || !existsSync(wavPath)) {
        return {
          ok: false,
          error: `ffmpeg conversion failed: ${redact(conv.stderr.trim() || `exit ${conv.exitCode}`).slice(0, 240)}`,
        };
      }
      inputPath = wavPath;
    }

    let cmd: string[];
    const rawLang = voice.language?.trim();
    // Normalize "auto" to undefined so whisper/mlx_whisper auto-detect language (mlx_whisper rejects `--language auto`).
    const lang = rawLang && rawLang.toLowerCase() !== "auto" ? rawLang : undefined;
    const initialPrompt = voice.initialPrompt?.trim() || undefined;
    if (backend.kind === "custom") {
      const template = voice.command!;
      let hasFilePlaceholder = false;
      cmd = template.map((arg) => {
        if (arg.includes("{file}")) {
          hasFilePlaceholder = true;
          arg = arg.replaceAll("{file}", inputPath);
        }
        if (arg.includes("{lang}")) {
          arg = arg.replaceAll("{lang}", lang || "auto");
        }
        return arg;
      });
      if (!hasFilePlaceholder) cmd.push(inputPath);
    } else if (backend.kind === "mlx_whisper") {
      const model = voice.model?.trim() || "mlx-community/whisper-large-v3-turbo";
      cmd = [
        backend.binary,
        inputPath,
        "--model",
        model,
        "--output-format",
        "txt",
        "--output-dir",
        tempWorkDir,
      ];
      if (lang) cmd.push("--language", lang);
      if (initialPrompt) cmd.push("--initial-prompt", initialPrompt);
    } else if (backend.kind === "whisper-cli") {
      cmd = [backend.binary, "-m", backend.modelPath!, "-f", inputPath, "-nt", "-np"];
      if (lang) cmd.push("-l", lang);
      if (initialPrompt) cmd.push("--prompt", initialPrompt);
    } else {
      cmd = [backend.binary, inputPath, "--output_format", "txt", "--output_dir", tempWorkDir];
      const model = voice.model?.trim();
      if (model) cmd.push("--model", model);
      if (lang) cmd.push("--language", lang);
      if (initialPrompt) cmd.push("--initial_prompt", initialPrompt);
    }

    const res = await runCommand(cmd, {
      env: safeEnv,
      timeoutMs: DEFAULT_STT_TIMEOUT_MS,
      signal: opts.signal,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: `${backend.kind} failed: ${redact(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`).slice(0, 240)}`,
      };
    }

    const baseStem = path.basename(inputPath, path.extname(inputPath));
    const fromTxt =
      backend.kind === "mlx_whisper" || backend.kind === "whisper"
        ? readTxtOutputIfPresent(tempWorkDir, baseStem)
        : null;
    const text = cleanTranscript(fromTxt ?? res.stdout);
    if (text.length === 0) {
      return { ok: false, error: "No speech detected in audio." };
    }
    return { ok: true, text, backend: backend.kind };
  } catch (err) {
    return { ok: false, error: `STT error: ${redact(errorMessage(err)).slice(0, 240)}` };
  } finally {
    try {
      rmSync(tempWorkDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** Detects a local CLI microphone recorder for TUI `Ctrl+R` / `/voice`. */
export function detectTuiRecorder(
  voice?: Pick<VoiceConfig, "recordCommand">,
  opts?: { platform?: string; locateBin?: (name: string) => string | null },
): TuiRecorderSpec | null {
  const platform = opts?.platform ?? process.platform;
  const env = process.env as Record<string, string | undefined>;
  const locate = opts?.locateBin ?? ((name: string) => locateOnPath(name, env));

  if (voice?.recordCommand && voice.recordCommand.length > 0) {
    return { kind: "custom", command: [...voice.recordCommand] };
  }
  const rec = locate("rec");
  if (rec) {
    return { kind: "rec", command: [rec, "-q", "-r", "16000", "-c", "1", "-b", "16", "{file}"] };
  }
  const sox = locate("sox");
  if (sox) {
    return { kind: "sox", command: [sox, "-d", "-q", "-r", "16000", "-c", "1", "-b", "16", "{file}"] };
  }
  const ffmpeg = locate("ffmpeg");
  if (ffmpeg) {
    if (platform === "darwin") {
      return {
        kind: "ffmpeg",
        command: [ffmpeg, "-y", "-f", "avfoundation", "-i", ":0", "-ar", "16000", "-ac", "1", "{file}"],
      };
    }
    if (platform === "linux") {
      return {
        kind: "ffmpeg",
        command: [ffmpeg, "-y", "-f", "pulse", "-i", "default", "-ar", "16000", "-ac", "1", "{file}"],
      };
    }
  }
  return null;
}

/** Substitutes `{file}` inside a recorder spec's argv array. */
export function buildRecorderArgs(spec: TuiRecorderSpec, outputFile: string): string[] {
  let replaced = false;
  const cmd = spec.command.map((arg) => {
    if (arg.includes("{file}")) {
      replaced = true;
      return arg.replaceAll("{file}", outputFile);
    }
    return arg;
  });
  if (!replaced) cmd.push(outputFile);
  return cmd;
}
