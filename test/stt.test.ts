import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { appConfigSchema } from "../src/config";
import { openDatabase } from "../src/db";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { startWsServer } from "../src/channels/ws-server";
import {
  DEFAULT_BILINGUAL_TECH_PROMPT,
  DEFAULT_RU_BILINGUAL_TECH_PROMPT,
  buildRecorderArgs,
  defaultBilingualPromptForLanguage,
  detectSttBackend,
  detectTuiRecorder,
  getVoiceStatus,
  transcribeAudioFile,
} from "../src/stt";

describe("local STT engine (v0.9.1)", () => {
  test("detectSttBackend prioritizes custom, mlx_whisper, whisper-cli with model, whisper, else null", () => {
    const baseVoice = appConfigSchema.parse({}).voice;
    expect(
      detectSttBackend({ ...baseVoice, command: ["/usr/bin/custom-stt", "{file}"] }, { locateBin: () => null }),
    ).toEqual({ kind: "custom", binary: "/usr/bin/custom-stt" });

    expect(
      detectSttBackend(baseVoice, {
        locateBin: (n) => (n === "mlx_whisper" ? "/opt/homebrew/bin/mlx_whisper" : null),
      }),
    ).toEqual({ kind: "mlx_whisper", binary: "/opt/homebrew/bin/mlx_whisper" });

    // whisper-cli without a model falls through
    expect(
      detectSttBackend(baseVoice, {
        locateBin: (n) => (n === "whisper-cli" ? "/opt/homebrew/bin/whisper-cli" : null),
        findWhisperModel: () => null,
      }),
    ).toBeNull();

    // whisper-cli with a model succeeds
    expect(
      detectSttBackend(baseVoice, {
        locateBin: (n) => (n === "whisper-cli" ? "/opt/homebrew/bin/whisper-cli" : null),
        findWhisperModel: () => "/tmp/ggml-base.bin",
      }),
    ).toEqual({ kind: "whisper-cli", binary: "/opt/homebrew/bin/whisper-cli", modelPath: "/tmp/ggml-base.bin" });

    const disabled = getVoiceStatus({ ...baseVoice, enabled: false }, { locateBin: () => "/bin/mlx_whisper" });
    expect(disabled.available).toBe(false);
    expect(disabled.enabled).toBe(false);
  });

  test("transcribeAudioFile runs custom argv without a shell, handles ffmpeg conversion, and redacts secrets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "herald-stt-test-"));
    const oggFile = path.join(dir, "note.ogg");
    writeFileSync(oggFile, Buffer.from("fake-ogg-bytes"));
    try {
      const voice = appConfigSchema.parse({
        voice: { command: ["/usr/local/bin/stt", "--lang", "{lang}", "{file}"], language: "ru" },
      }).voice;
      let captured: string[] = [];
      const res = await transcribeAudioFile(oggFile, {
        voice,
        runCommand: async (cmd) => {
          captured = cmd;
          return { exitCode: 0, stdout: "[00:00.000 --> 00:02.000] Привет мир\n", stderr: "" };
        },
      });
      expect(res).toEqual({ ok: true, text: "Привет мир", backend: "custom" });
      expect(captured).toEqual(["/usr/local/bin/stt", "--lang", "ru", oggFile]);

      // whisper-cli transcodes non-wav via ffmpeg first
      const whisperVoice = appConfigSchema.parse({}).voice;
      const calls: string[][] = [];
      const wRes = await transcribeAudioFile(oggFile, {
        voice: whisperVoice,
        locateBin: (n) => (n === "whisper-cli" ? "/bin/whisper-cli" : n === "ffmpeg" ? "/bin/ffmpeg" : null),
        findWhisperModel: () => "/tmp/ggml-small.bin",
        runCommand: async (cmd) => {
          calls.push(cmd);
          if (cmd[0] === "/bin/ffmpeg") {
            const outWav = cmd[cmd.length - 1]!;
            writeFileSync(outWav, Buffer.from("RIFFfake"));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "Hello from whisper\n", stderr: "" };
        },
      });
      expect(wRes).toEqual({ ok: true, text: "Hello from whisper", backend: "whisper-cli" });
      expect(calls[0]?.[0]).toBe("/bin/ffmpeg");
      expect(calls[1]?.[0]).toBe("/bin/whisper-cli");

      // Secret redaction on stderr error
      const errRes = await transcribeAudioFile(oggFile, {
        voice,
        secrets: ["TOP_SECRET_TOK"],
        runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "boom TOP_SECRET_TOK" }),
      });
      expect(errRes.ok).toBe(false);
      if (!errRes.ok) expect(errRes.error).not.toContain("TOP_SECRET_TOK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectTuiRecorder and buildRecorderArgs select rec, sox, or ffmpeg", () => {
    const rec = detectTuiRecorder(undefined, { locateBin: (n) => (n === "rec" ? "/bin/rec" : null) });
    expect(rec?.kind).toBe("rec");
    expect(buildRecorderArgs(rec!, "/tmp/a.wav")).toContain("/tmp/a.wav");

    const ffDarwin = detectTuiRecorder(undefined, {
      platform: "darwin",
      locateBin: (n) => (n === "ffmpeg" ? "/opt/homebrew/bin/ffmpeg" : null),
    });
    expect(ffDarwin?.kind).toBe("ffmpeg");
    expect(ffDarwin?.command).toContain("avfoundation");
  });

  test("ws-server serves /api/voice/status and /api/voice/transcribe with bearer auth", async () => {
    const db = openDatabase(":memory:");
    const cfg = appConfigSchema.parse({ profile: "voice-test", projects: [{ slug: "demo", paths: ["/tmp"] }] });
    const orch = new HubOrchestrator({
      db,
      config: cfg,
      secrets: [],
      runnerFactory: () => {
        throw new Error("unused");
      },
      cwd: "/tmp",
    });
    const ws = await startWsServer({
      port: 0,
      token: "vtok",
      orchestrator: orch,
      db,
      api: {
        getVoiceStatus: () => ({ enabled: true, available: true, backend: "custom", autoSend: false }),
        transcribeVoice: async ({ audioBytes }) => ({
          ok: true,
          text: `bytes:${audioBytes.byteLength}`,
          backend: "custom",
        }),
      },
      meta: { profile: "voice-test", version: "0.9.1", executionMode: "gated", models: { hub: "", worker: "", judge: "" }, telegramEnabled: false, projects: [] },
    });
    try {
      const headers = { authorization: "Bearer vtok", "content-type": "application/json" };
      const stRes = await fetch(`http://127.0.0.1:${ws.port}/api/voice/status`, { headers });
      expect(stRes.status).toBe(200);
      expect((await stRes.json()) as { backend: string }).toMatchObject({ backend: "custom" });

      const unauth = await fetch(`http://127.0.0.1:${ws.port}/api/voice/transcribe`, {
        method: "POST",
        body: JSON.stringify({ dataBase64: Buffer.from("abc").toString("base64") }),
      });
      expect(unauth.status).toBe(401);

      const trRes = await fetch(`http://127.0.0.1:${ws.port}/api/voice/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dataBase64: Buffer.from("abc123").toString("base64"), mimeType: "audio/wav", fileName: "a.wav" }),
      });
      expect(trRes.status).toBe(200);
      expect(await trRes.json()).toEqual({ ok: true, text: "bytes:6", backend: "custom" });
    } finally {
      await ws.close();
      db.close();
    }
  });

  test("transcribeAudioFile passes --model to mlx_whisper (default large-v3-turbo or configured voice.model)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "herald-stt-mlx-"));
    const wavFile = path.join(dir, "note.wav");
    writeFileSync(wavFile, Buffer.from("fake-wav-bytes"));
    try {
      const seen: string[][] = [];
      const fakeRun = async (cmd: string[]) => {
        seen.push(cmd);
        const outDirIdx = cmd.indexOf("--output-dir");
        const outDir = outDirIdx >= 0 ? cmd[outDirIdx + 1]! : dir;
        writeFileSync(path.join(outDir, "note.txt"), "Привет мир");
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const baseVoice = appConfigSchema.parse({}).voice;
      const r1 = await transcribeAudioFile(wavFile, {
        voice: { ...baseVoice, language: "ru" },
        locateBin: (n) => (n === "mlx_whisper" ? "/usr/local/bin/mlx_whisper" : null),
        runCommand: fakeRun,
      });
      expect(r1.ok).toBe(true);
      expect(seen[0]).toContain("--model");
      expect(seen[0]).toContain("mlx-community/whisper-large-v3-turbo");
      expect(seen[0]).toContain("--language");
      expect(seen[0]).toContain("ru");

      const r2 = await transcribeAudioFile(wavFile, {
        voice: { ...baseVoice, model: "mlx-community/whisper-medium" },
        locateBin: (n) => (n === "mlx_whisper" ? "/usr/local/bin/mlx_whisper" : null),
        runCommand: fakeRun,
      });
      expect(r2.ok).toBe(true);
      expect(seen[1]).toContain("mlx-community/whisper-medium");

      // "auto" omits --language for mlx_whisper; initialPrompt forwards via --initial-prompt
      const r3 = await transcribeAudioFile(wavFile, {
        voice: {
          ...baseVoice,
          language: "auto",
          initialPrompt: "Keep API, Git, and PR in English.",
        },
        locateBin: (n) => (n === "mlx_whisper" ? "/usr/local/bin/mlx_whisper" : null),
        runCommand: fakeRun,
      });
      expect(r3.ok).toBe(true);
      expect(seen[2]).not.toContain("--language");
      expect(seen[2]).toContain("--initial-prompt");
      expect(seen[2]).toContain("Keep API, Git, and PR in English.");

      // whisper-cli forwards initialPrompt via --prompt and omits -l for "auto"
      const r4 = await transcribeAudioFile(wavFile, {
        voice: {
          ...baseVoice,
          language: "auto",
          initialPrompt: "Keep API in English.",
        },
        locateBin: (n) => (n === "whisper-cli" ? "/usr/local/bin/whisper-cli" : null),
        findWhisperModel: () => "/tmp/ggml-base.bin",
        runCommand: async (cmd) => {
          seen.push(cmd);
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });
      expect(r4.ok).toBe(true);
      expect(seen[3]).not.toContain("-l");
      expect(seen[3]).toContain("--prompt");
      expect(seen[3]).toContain("Keep API in English.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaultBilingualPromptForLanguage picks Russian-lead prompt for ru or ru_* locale", () => {
    expect(defaultBilingualPromptForLanguage("ru", { LANG: "en_US.UTF-8" })).toBe(
      DEFAULT_RU_BILINGUAL_TECH_PROMPT,
    );
    expect(defaultBilingualPromptForLanguage("auto", { LANG: "ru_RU.UTF-8" })).toBe(
      DEFAULT_RU_BILINGUAL_TECH_PROMPT,
    );
    expect(defaultBilingualPromptForLanguage(null, { LC_ALL: "ru_BY.UTF-8" })).toBe(
      DEFAULT_RU_BILINGUAL_TECH_PROMPT,
    );
    expect(defaultBilingualPromptForLanguage("en", { LANG: "ru_RU.UTF-8" })).toBe(
      DEFAULT_BILINGUAL_TECH_PROMPT,
    );
    expect(defaultBilingualPromptForLanguage("auto", { LANG: "en_US.UTF-8" })).toBe(
      DEFAULT_BILINGUAL_TECH_PROMPT,
    );
    expect(DEFAULT_BILINGUAL_TECH_PROMPT).toContain("?");
    expect(DEFAULT_RU_BILINGUAL_TECH_PROMPT).toContain("?");
  });
});
