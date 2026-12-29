// Pull / merge request extraction and optional post-push creation (v0.9.0).
//
// Strictly validates URL schemes (http/https only), redacts secrets from all
// returned diagnostics, and never throws so PR tooling hiccups never fail a
// completed task.

import { spawn } from "node:child_process";
import type { ProjectConfig } from "../config";
import { redactSecrets } from "../redact";
import { errorMessage } from "../util";
import { isValidHttpUrl, type TaskRecord } from "./state";

const PR_URL_RE =
  /https?:\/\/[^\s"'<>()[\]]+\/(?:pull|pull-requests|merge_requests)\/\d+(?:[^\s"'<>()[\]]*)?/i;
const ANY_HTTP_URL_RE = /https?:\/\/[^\s"'<>()[\]]+/i;

function stripTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]>"']+$/g, "");
}

/** Extracts the first GitHub / Bitbucket / GitLab PR or MR URL from free text. */
export function extractPrUrl(text: string): string | null {
  const match = PR_URL_RE.exec(text);
  if (!match) return null;
  const cleaned = stripTrailingPunctuation(match[0]);
  return isValidHttpUrl(cleaned) ? cleaned : null;
}

/** Extracts the first http(s) URL from explicit `prCommand` stdout. */
export function extractAnyHttpUrl(text: string): string | null {
  const match = ANY_HTTP_URL_RE.exec(text);
  if (!match) return null;
  const cleaned = stripTrailingPunctuation(match[0]);
  return isValidHttpUrl(cleaned) ? cleaned : null;
}

export interface PrCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type PrCommandRunner = (
  cmd: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
) => Promise<PrCommandResult>;

const DEFAULT_PR_TIMEOUT_MS = 60_000;

async function defaultRunPrCommand(
  cmd: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
): Promise<PrCommandResult> {
  return await new Promise<PrCommandResult>((resolve) => {
    let settled = false;
    const finish = (result: PrCommandResult): void => {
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

export interface CreateOrFindPrOptions {
  project: ProjectConfig;
  task: TaskRecord;
  worktreePath: string;
  branchName: string;
  summary: string;
  env: Record<string, string>;
  secrets: string[];
  signal?: AbortSignal;
  runCommand?: PrCommandRunner;
}

/**
 * Optionally creates or looks up a PR for a completed task branch.
 * - `project.prCommand` wins when set (runs via `sh -c` with `HERALD_*` env vars).
 * - Otherwise, if `project.prMode` is `"draft"` or `"ready"`, runs `gh pr create`
 *   (falling back to `gh pr view <branch>` if the PR already exists).
 * Never throws; returns `{ url: null, warning }` on failure.
 */
export async function createOrFindPullRequest(
  opts: CreateOrFindPrOptions,
): Promise<{ url: string | null; warning?: string }> {
  const { project, task, worktreePath, branchName, summary, secrets, signal } = opts;
  const runCommand = opts.runCommand ?? defaultRunPrCommand;
  const redact = (value: string): string => redactSecrets(value, secrets);

  const prMode = project.prMode ?? "none";
  const hasCustom = project.prCommand !== undefined && project.prCommand.trim().length > 0;
  if (!hasCustom && prMode === "none") {
    return { url: null };
  }

  try {
    if (hasCustom) {
      const env: Record<string, string> = {
        ...opts.env,
        HERALD_TASK_ID: task.id,
        HERALD_TASK_TITLE: task.title,
        HERALD_BRANCH: branchName,
        HERALD_BASE_BRANCH: project.defaultBranch,
        HERALD_SUMMARY: summary.slice(0, 4000),
        HERALD_PR_MODE: prMode,
      };
      const res = await runCommand(["sh", "-c", project.prCommand!], {
        cwd: worktreePath,
        env,
        timeoutMs: DEFAULT_PR_TIMEOUT_MS,
        signal,
      });
      if (res.exitCode !== 0) {
        const msg = redact(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
        return { url: null, warning: `prCommand failed: ${msg.slice(0, 300)}` };
      }
      const url = extractPrUrl(res.stdout) ?? extractAnyHttpUrl(res.stdout);
      return url ? { url } : { url: null, warning: "prCommand succeeded but printed no HTTP(S) URL" };
    }

    const args = [
      "gh",
      "pr",
      "create",
      "--base",
      project.defaultBranch,
      "--head",
      branchName,
      "--title",
      task.title.slice(0, 120),
      "--body",
      summary.slice(0, 8000),
    ];
    if (prMode === "draft") args.push("--draft");

    const createRes = await runCommand(args, {
      cwd: worktreePath,
      env: opts.env,
      timeoutMs: DEFAULT_PR_TIMEOUT_MS,
      signal,
    });
    if (createRes.exitCode === 0) {
      const url = extractPrUrl(createRes.stdout) ?? extractAnyHttpUrl(createRes.stdout);
      return url ? { url } : { url: null, warning: "gh pr create succeeded but printed no URL" };
    }

    const combinedErr = `${createRes.stderr}\n${createRes.stdout}`;
    if (/already exists/i.test(combinedErr)) {
      const viewRes = await runCommand(
        ["gh", "pr", "view", branchName, "--json", "url", "--jq", ".url"],
        { cwd: worktreePath, env: opts.env, timeoutMs: DEFAULT_PR_TIMEOUT_MS, signal },
      );
      if (viewRes.exitCode === 0) {
        const url = extractPrUrl(viewRes.stdout) ?? extractAnyHttpUrl(viewRes.stdout);
        if (url) return { url };
      }
    }

    return {
      url: null,
      warning: `gh pr create failed: ${redact(createRes.stderr.trim() || createRes.stdout.trim() || `exit ${createRes.exitCode}`).slice(0, 300)}`,
    };
  } catch (err) {
    return { url: null, warning: `PR creation error: ${redact(errorMessage(err)).slice(0, 300)}` };
  }
}
