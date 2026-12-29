// Deterministic, read-only project repository inspection for auto-onboarding.
// Never reads `.env*` file contents — only checks filenames for worktreeSetup
// symlink suggestions.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeSetupConfig } from "./config";

export interface ProjectOnboardReport {
  repoPath: string;
  defaultBranch: string;
  packageManager: "bun" | "pnpm" | "yarn" | "npm" | "cargo" | "go" | "unknown";
  suggestedWorktreeSetup: WorktreeSetupConfig;
  suggestedFacts: string[];
  markers: string[];
}

const ENV_CANDIDATES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.test",
] as const;

async function detectDefaultBranch(repoPath: string): Promise<string> {
  try {
    const proc = Bun.spawn(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: repoPath,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    const code = await proc.exited;
    if (code === 0 && out.length > 0) {
      const stripped = out.replace(/^origin\//, "");
      if (stripped.length > 0) return stripped;
    }
  } catch {
    // Fallback below.
  }
  try {
    const proc = Bun.spawn(["git", "branch", "--show-current"], {
      cwd: repoPath,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    const code = await proc.exited;
    if (code === 0 && (out === "main" || out === "master")) return out;
  } catch {
    // Fallback below.
  }
  return "main";
}

function readPackageScripts(repoPath: string): Record<string, string> {
  const pkgPath = join(repoPath, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: unknown };
    if (parsed.scripts === null || typeof parsed.scripts !== "object" || Array.isArray(parsed.scripts)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.scripts as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Inspects a project repository deterministically to suggest `worktreeSetup`
 * (relative env symlinks + dependency install command), default branch, and
 * concise project facts. Read-only; never reads `.env*` contents.
 */
export async function inspectProjectRepo(repoPath: string): Promise<ProjectOnboardReport> {
  const has = (rel: string) => existsSync(join(repoPath, rel));
  let rootEntries: string[] = [];
  try {
    rootEntries = readdirSync(repoPath);
  } catch {
    rootEntries = [];
  }

  let packageManager: ProjectOnboardReport["packageManager"] = "unknown";
  let setupCommand = "";
  if (has("bun.lock") || has("bun.lockb")) {
    packageManager = "bun";
    setupCommand = "bun install --frozen-lockfile";
  } else if (has("pnpm-lock.yaml")) {
    packageManager = "pnpm";
    setupCommand = "pnpm install --frozen-lockfile";
  } else if (has("yarn.lock")) {
    packageManager = "yarn";
    setupCommand = "yarn install --frozen-lockfile";
  } else if (has("package-lock.json")) {
    packageManager = "npm";
    setupCommand = "npm ci --prefer-offline --no-audit --no-fund";
  } else if (has("Cargo.toml")) {
    packageManager = "cargo";
    setupCommand = "cargo fetch";
  } else if (has("go.mod")) {
    packageManager = "go";
    setupCommand = "go mod download";
  }

  const symlinkFiles = ENV_CANDIDATES.filter((rel) => has(rel));
  const markers: string[] = [];
  const suggestedFacts: string[] = [];

  if (packageManager !== "unknown" && setupCommand.length > 0) {
    suggestedFacts.push(`Dependency install in fresh worktrees uses \`${setupCommand}\` (${packageManager}).`);
  }

  const scripts = readPackageScripts(repoPath);
  const interestingScripts = ["test", "typecheck", "lint", "build", "e2e"].filter(
    (name) => typeof scripts[name] === "string" && scripts[name]!.trim().length > 0,
  );
  if (interestingScripts.length > 0) {
    const runner = packageManager === "bun" ? "bun run" : packageManager === "pnpm" ? "pnpm" : packageManager === "yarn" ? "yarn" : "npm run";
    suggestedFacts.push(
      `Available package scripts: ${interestingScripts.map((s) => `\`${runner} ${s}\``).join(", ")}.`,
    );
  }

  const hasNext = rootEntries.some((name) => /^next\.config\.(js|mjs|cjs|ts)$/.test(name));
  if (hasNext) {
    markers.push("nextjs");
    suggestedFacts.push("Next.js project (next.config.* present).");
  }
  const hasPlaywright = rootEntries.some((name) => /^playwright\.config\.(js|mjs|cjs|ts)$/.test(name));
  if (hasPlaywright) {
    markers.push("playwright");
    suggestedFacts.push("Playwright E2E configuration detected (playwright.config.*).");
  }
  if (has("docs/wiki")) {
    markers.push("docs/wiki");
    suggestedFacts.push("Project maintains a docs/wiki/ knowledge base.");
  }
  if (has("AGENTS.md")) {
    markers.push("AGENTS.md");
    suggestedFacts.push("Follow repository rules in AGENTS.md.");
  }
  if (has("CLAUDE.md")) {
    markers.push("CLAUDE.md");
    suggestedFacts.push("Follow repository rules in CLAUDE.md.");
  }

  const defaultBranch = await detectDefaultBranch(repoPath);
  return {
    repoPath,
    defaultBranch,
    packageManager,
    suggestedWorktreeSetup: {
      symlinkFiles: [...symlinkFiles],
      setupCommand,
      timeoutSec: 300,
    },
    suggestedFacts,
    markers,
  };
}
