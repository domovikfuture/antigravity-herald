import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync, type Stats } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { DEFAULT_MAX_ATTACHMENT_BYTES, DEFAULT_MAX_INBOUND_BYTES, HARD_MAX_ATTACHMENT_BYTES } from "./media";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Resolves the default hub home directory:
 * - `HERALD_HOME` env var when set to a non-empty trimmed value,
 * - else `~/.herald`.
 */
export function defaultHomeDir(): string {
  const fromEnv = process.env.HERALD_HOME?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return path.join(os.homedir(), ".herald");
}

// ---------------------------------------------------------------------------
// Zod schema (spec section 5.2)
// ---------------------------------------------------------------------------

/** A guardrail pattern must compile as a RegExp so bad patterns fail at load time. */
const patternSchema = z
  .string()
  .refine(
    (pattern) => {
      try {
        new RegExp(pattern);
        return true;
      } catch {
        return false;
      }
    },
    { message: "must be a valid regular expression" },
  );

const positiveIntSchema = z.number().int().min(1);

// Every nested object uses `.prefault({})`: the empty default is parsed
// through the schema, so the field defaults above are the single source of
// truth (a literal `.default({...})` would have to repeat them).

// Attachment size limits are capped at the Bot API ceiling (spec §3.3/§3.4:
// a configured value above 49 MB is rejected at load time).
const telegramByteLimitSchema = z.number().int().min(1).max(HARD_MAX_ATTACHMENT_BYTES);

export const TELEGRAM_VERBOSITY_LEVELS = ["quiet", "normal", "verbose"] as const;
export type TelegramVerbosity = (typeof TELEGRAM_VERBOSITY_LEVELS)[number];

export const TELEGRAM_LANGUAGES = [
  "en",
  "ru",
  "es",
  "de",
  "fr",
  "it",
  "pt",
  "nl",
  "pl",
  "zh-cn",
  "zh-tw",
] as const;
export type TelegramLanguage = (typeof TELEGRAM_LANGUAGES)[number];

const telegramSchema = z
  .object({
    allowedUserIds: z.array(z.number().int()).default([]),
    // Outbound `MEDIA:` delivery limit and inbound download limit (spec §3.3, §3.4).
    maxAttachmentBytes: telegramByteLimitSchema.default(DEFAULT_MAX_ATTACHMENT_BYTES),
    maxInboundBytes: telegramByteLimitSchema.default(DEFAULT_MAX_INBOUND_BYTES),
    // Over-long finals/notices: chunked messages or a single .md document.
    longMessages: z.enum(["chunk", "document"]).default("chunk"),
    // Outbound notification filtering and compact formatting level.
    verbosity: z.enum(TELEGRAM_VERBOSITY_LEVELS).default("normal"),
    // UI language for Telegram notices, approval cards, and button labels.
    language: z.enum(TELEGRAM_LANGUAGES).default("en"),
  })
  .prefault({});

export const HUB_WAKE_EVENTS = ["task_done", "task_failed", "task_blocked", "wave_finished"] as const;
export type HubWakeEvent = (typeof HUB_WAKE_EVENTS)[number];
export const DEFAULT_HUB_WAKE_ON: readonly HubWakeEvent[] = ["task_done", "task_failed", "wave_finished"];

const hubSchema = z
  .object({
    wakeOn: z.array(z.enum(HUB_WAKE_EVENTS)).default([...DEFAULT_HUB_WAKE_ON]),
  })
  .prefault({});

export const DEFAULT_ACP_COMMAND = ["agy", "acp", "--stdio"] as const;

const acpSchema = z
  .object({
    command: z
      .array(z.string().min(1))
      .min(1)
      .refine(
        (cmd) => !cmd.some((arg) => arg.includes("--dangerously-skip-permissions")),
        { message: "acp.command must never include --dangerously-skip-permissions" },
      )
      .default([...DEFAULT_ACP_COMMAND]),
  })
  .prefault({});

const modelsSchema = z
  .object({
    hub: z.string().default(""),
    worker: z.string().default(""),
    complexWorker: z.string().default(""),
    workerFallback: z.array(z.string().min(1)).default([]),
    judge: z.string().default(""),
    reflector: z.string().default(""),
    curator: z.string().default(""),
  })
  .prefault({});

export const PREVENT_SLEEP_MODES = ["off", "while-busy", "always"] as const;
export type PreventSleepMode = (typeof PREVENT_SLEEP_MODES)[number];

const runtimeSchema = z
  .object({
    maxInProgress: positiveIntSchema.default(1),
    maxTasksPerDay: z.number().int().min(0).max(1000).default(0),
    quotaFloorPct: z.number().int().min(0).max(95).default(0),
    preventSleep: z.enum(PREVENT_SLEEP_MODES).default("off"),
    // Pause preventSleep when running on battery at or below this percentage (0 disables).
    lowBatterySleepPct: z.number().int().min(0).max(50).default(15),
    acpIdleTimeoutSec: positiveIntSchema.default(900),
    taskTimeoutSec: positiveIntSchema.default(3600),
    // Abort a hung worker/judge/integrator ACP turn after this many silent seconds (paused during waiting_approval); 0 disables.
    workerInactivityTimeoutSec: z.number().int().min(0).default(600),
    approvalTimeoutSec: positiveIntSchema.default(1800),
    quotaBackoffSec: positiveIntSchema.default(900),
    // Script-only cron job budget (chat-ops spec §4.1); whole process group killed on expiry.
    scriptTimeoutSec: positiveIntSchema.default(300),
    // Automatic background worktree cleanup retention (hours after done/cancelled); 0 disables.
    worktreeRetentionHours: z.number().int().min(0).default(48),
  })
  .prefault({});

const executionSchema = z
  .object({
    mode: z.enum(["gated", "single-pass"]).default("gated"),
    maxJudgeRounds: positiveIntSchema.default(2),
    finalizerCommand: z.string().default(""),
  })
  .prefault({});

export const GUARDRAILS_MODES = ["auto", "workspace", "strict", "supervised-shell"] as const;
export type GuardrailsMode = (typeof GUARDRAILS_MODES)[number];
export const SANDBOX_MODES = ["off", "os"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];
export type McpPermissionDecision = "allow" | "ask" | "deny";

const mcpPermissionDecisionSchema = z.enum(["allow", "ask", "deny"]);

const supervisorSchema = z
  .object({
    model: z.string().min(1).optional(),
    timeoutSec: positiveIntSchema.default(45),
  })
  .prefault({});

export const LEGACY_FORCE_PUSH_DENY_PATTERN = "git\\s+push\\s+.*--force";
export const LEGACY_BROAD_RM_RF_PATTERN = "rm\\s+-rf\\s+/";
const GIT_PUSH_PREFIX = "git\\s+(?:-[^\\s]+(?:\\s+[^\\s-]+)?\\s+)*push\\b";
const FORCE_PUSH_INDICATOR = "(?:--force(?:-with-lease|-if-includes)?|\\s-[a-zA-Z]*f[a-zA-Z]*\\b|\\s\\+[A-Za-z0-9_./:-]+)";
export const FORCE_PUSH_ANY_PATTERN = `${GIT_PUSH_PREFIX}.*${FORCE_PUSH_INDICATOR}`;
export const FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS: readonly string[] = [
  `${GIT_PUSH_PREFIX}.*${FORCE_PUSH_INDICATOR}.*\\b(?:main|master)\\b`,
  `${GIT_PUSH_PREFIX}.*\\b(?:main|master)\\b.*${FORCE_PUSH_INDICATOR}`,
  `${GIT_PUSH_PREFIX}.*\\s\\+(?:[^\\s]*:)?(?:main|master)\\b`,
];
const RM_TOKEN_END = "(?=$|[\\s;&|)'\"}\\]])";
export const RM_ARGS_GAP = "(?:[^;&|\\n]*\\s)?";
export const DESTRUCTIVE_RM_TARGET = [
  `/(?:\\*|\\.(?=/|$|[\\s;&|)'"}\\]]))?${RM_TOKEN_END}`,
  `~(?:/[^\\s;&|)'"}\\]]*)?`,
  `\\$(?:HOME|\\{HOME\\})(?:/[^\\s;&|)'"}\\]]*)?`,
  `\\.\\.(?:/|$|[\\s;&|)'"}\\]])`,
  `/(?:Users|home)(?:/(?:[^/\\s;&|)'"}\\]]+/?(?:\\*)?|\\*)?)?${RM_TOKEN_END}`,
  `/(?:System|etc|usr|bin|sbin|lib|boot|Library|Applications|private/etc)(?:/|$|[\\s;&|)'"}\\]])`,
  `/(?:private/)?var(?!(?:/folders/|/tmp/)[^\\s;&|)'"}\\]*])(?:/|$|[\\s;&|)'"}\\]])`,
  `/(?:private/)?tmp/?(?:\\*)?${RM_TOKEN_END}`,
].join("|");
export const DESTRUCTIVE_RM_RF_PATTERN = `\\brm\\s+-(?!-)[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\\s+${RM_ARGS_GAP}(?:${DESTRUCTIVE_RM_TARGET})`;
export const DEFAULT_REQUIRE_APPROVAL_PATTERNS: readonly string[] = [
  "git\\s+push.*\\b(main|master)\\b",
  FORCE_PUSH_ANY_PATTERN,
  "prisma\\s+migrate\\s+reset",
  "DROP\\s+(TABLE|DATABASE)",
  DESTRUCTIVE_RM_RF_PATTERN,
];

const guardrailsSchema = z
  .object({
    mode: z.enum(GUARDRAILS_MODES).default("workspace"),
    sandbox: z.enum(SANDBOX_MODES).default("off"),
    autoAllowReadInsideWorkspace: z.boolean().default(true),
    autoAllowSafeTools: z.array(z.string()).default(["read_file", "grep_search", "find_by_name"]),
    allowedReadPaths: z.array(z.string().min(1)).default([]),
    allowCommandPatterns: z.array(patternSchema).default([]),
    mcpPolicy: z.record(z.string().min(1), mcpPermissionDecisionSchema).default({}),
    requireApprovalPatterns: z
      .array(patternSchema)
      .default([...DEFAULT_REQUIRE_APPROVAL_PATTERNS]),
    denyPatterns: z
      .array(patternSchema)
      .default(["--no-verify", ...FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS]),
    supervisor: supervisorSchema,
  })
  .prefault({});

const projectGuardrailsOverrideSchema = z.object({
  mode: z.enum(GUARDRAILS_MODES).optional(),
  sandbox: z.enum(SANDBOX_MODES).optional(),
  autoAllowReadInsideWorkspace: z.boolean().optional(),
  autoAllowSafeTools: z.array(z.string()).optional(),
  allowedReadPaths: z.array(z.string().min(1)).optional(),
  allowCommandPatterns: z.array(patternSchema).optional(),
  mcpPolicy: z.record(z.string().min(1), mcpPermissionDecisionSchema).optional(),
  requireApprovalPatterns: z.array(patternSchema).optional(),
  denyPatterns: z.array(patternSchema).optional(),
  supervisor: z
    .object({
      model: z.string().min(1).optional(),
      timeoutSec: positiveIntSchema.optional(),
    })
    .optional(),
});

export type ProjectGuardrailsOverride = z.infer<typeof projectGuardrailsOverrideSchema>;

export type SkillsRepoMode = "off" | "read" | "write";
const skillsRepoModeSchema = z.enum(["off", "read", "write"]);

export const MCP_ROLES = ["hub", "worker", "judge"] as const;
export type McpRole = (typeof MCP_ROLES)[number];

const MCP_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

const mcpRoleSchema = z.enum(MCP_ROLES);

const mcpCommandSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, { message: "must not be blank" })
  .refine((value) => !value.includes("\0"), { message: "must not contain null bytes" });

const mcpHttpUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "must be a valid http:// or https:// URL" },
  );

const mcpServerBase = {
  name: z.string().regex(MCP_NAME_RE, {
    message: "must match /^[a-z0-9][a-z0-9._-]*$/",
  }),
  enabled: z.boolean().default(true),
  roles: z.array(mcpRoleSchema).min(1).default(["hub", "worker"]),
};

export const mcpServerConfigSchema = z.discriminatedUnion("type", [
  z.object({
    ...mcpServerBase,
    type: z.literal("stdio"),
    command: mcpCommandSchema,
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    ...mcpServerBase,
    type: z.literal("http"),
    url: mcpHttpUrlSchema,
    headers: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    ...mcpServerBase,
    type: z.literal("sse"),
    url: mcpHttpUrlSchema,
    headers: z.record(z.string(), z.string()).default({}),
  }),
]);

export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

function refineUniqueMcpNames(
  servers: ReadonlyArray<{ name: string }>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < servers.length; i++) {
    const name = servers[i]!.name;
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: [i, "name"],
        message: `duplicate MCP server name "${name}"`,
      });
    }
    seen.add(name);
  }
}

const mcpServerListSchema = z.array(mcpServerConfigSchema).superRefine(refineUniqueMcpNames);

const worktreeSetupSchema = z.object({
  symlinkFiles: z.array(z.string().min(1)).default([]),
  setupCommand: z.string().optional(),
  timeoutSec: positiveIntSchema.default(300),
});

export type WorktreeSetupConfig = z.infer<typeof worktreeSetupSchema>;

export const PROJECT_PR_MODES = ["none", "draft", "ready"] as const;
export type ProjectPrMode = (typeof PROJECT_PR_MODES)[number];

const projectSchema = z
  .object({
    slug: z.string().min(1),
    name: z.string().optional(),
    paths: z.array(z.string().min(1)).min(1),
    defaultBranch: z.string().default("main"),
    group: z.string().trim().min(1, { message: "must not be blank" }).optional(),
    workflowFile: z.string().optional(),
    skillsRepo: skillsRepoModeSchema.default("read"),
    mcpServers: mcpServerListSchema.optional(),
    guardrails: projectGuardrailsOverrideSchema.optional(),
    worktreeSetup: worktreeSetupSchema.optional(),
    prMode: z.enum(PROJECT_PR_MODES).optional(),
    prCommand: z.string().min(1).optional(),
  })
  .transform((project) => ({ ...project, name: project.name ?? project.slug }));

const cronJobSchema = z.object({
  id: z.string().min(1),
  cron: z.string().optional(),
  intervalSec: positiveIntSchema.optional(),
  timezone: z.string().optional(),
  monitorCommand: z.string().optional(),
  prompt: z.string().optional(),
  // Script-only job (chat-ops spec §4.1). Kept optional WITHOUT `.default`:
  // the cross-field validation needs to know whether `deliver` was written;
  // the defaults (`always`, `false`) are applied at the use site (scheduler).
  scriptCommand: z.string().optional(),
  deliver: z.enum(["always", "on-change", "non-empty", "failure"]).optional(),
  // A configured `projects[].slug` (memory-facts II spec §4.2): the prompt
  // jobs of that project get its facts appendix. Validated against the
  // configured slugs by `cron add` only — a project removed later must not
  // stop the job (it runs without its facts; `herald doctor` warns).
  project: z.string().optional(),
  paused: z.boolean().optional(),
});

const curatorSchema = z
  .object({
    enabled: z.boolean().default(true),
    intervalHours: positiveIntSchema.default(24),
    minIdleMinutes: positiveIntSchema.default(10),
    staleAfterDays: positiveIntSchema.default(30),
    archiveAfterDays: positiveIntSchema.default(90),
    consolidate: z.boolean().default(true),
    consolidateMinSkills: positiveIntSchema.default(4),
  })
  .prefault({});

const skillsSchema = z
  .object({
    enabled: z.boolean().default(true),
    autoLearn: z.enum(["off", "propose", "auto"]).default("auto"),
    reflectOn: z.array(z.enum(["done", "failed", "blocked"])).default(["done", "failed", "blocked"]),
    reflectorTimeoutSec: positiveIntSchema.default(180),
    maxLessonsPerTask: z.number().int().min(0).default(2),
    maxIndexChars: positiveIntSchema.default(6000),
    maxSkillBytes: positiveIntSchema.default(16384),
    maxDirBytes: positiveIntSchema.default(1048576),
    disabled: z.array(z.string().min(1)).default([]),
    forbiddenPatterns: z.array(patternSchema).default([]),
    curator: curatorSchema,
  })
  .prefault({});

// Lifecycle event hooks (chat-ops spec §6): executables in <home>/hooks/.
const hooksSchema = z
  .object({
    enabled: z.boolean().default(true),
    timeoutSec: positiveIntSchema.default(30),
  })
  .prefault({});

// Persona, memory and project facts files (chat-ops spec §7; memory-facts spec
// §4): per-file char limits for the comment-stripped text injected into the hub
// and cron prompts — the three hub-home files plus one limit for each
// project's facts file projects/<slug>/memory.md — the bound of the
// `memory consolidate` session, and whether reflection auto-consolidates full
// or near-limit fact files.
const memorySchema = z
  .object({
    soulMaxChars: positiveIntSchema.default(1500),
    userMaxChars: positiveIntSchema.default(2500),
    memoryMaxChars: positiveIntSchema.default(2500),
    projectMaxChars: positiveIntSchema.default(1500),
    consolidateTimeoutSec: positiveIntSchema.default(120),
    autoConsolidate: z.boolean().default(true),
  })
  .prefault({});

export const WEBHOOK_EVENT_KINDS = ["done", "failed", "blocked", "approval", "wave"] as const;
export type WebhookEventKind = (typeof WEBHOOK_EVENT_KINDS)[number];

const webhookUrlSchema = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: "webhook URL must use http:// or https://" });

const notificationsSchema = z
  .object({
    desktop: z.boolean().default(true),
    slackWebhookUrl: webhookUrlSchema.optional(),
    discordWebhookUrl: webhookUrlSchema.optional(),
    webhookEvents: z.array(z.enum(WEBHOOK_EVENT_KINDS)).default([...WEBHOOK_EVENT_KINDS]),
  })
  .prefault({});

const voiceSchema = z
  .object({
    enabled: z.boolean().default(true),
    command: z.array(z.string().min(1)).min(1).optional(),
    model: z.string().min(1).max(200).optional(),
    language: z.string().min(1).max(16).optional(),
    initialPrompt: z.string().min(1).max(500).optional(),
    recordCommand: z.array(z.string().min(1)).min(1).optional(),
    maxDurationSec: positiveIntSchema.default(300),
    maxBytes: z.number().int().min(1024).max(25 * 1024 * 1024).default(20 * 1024 * 1024),
    autoSend: z.boolean().default(false),
  })
  .prefault({});

export const appConfigSchema = z.object({
  profile: z.string().default("default"),
  wsPort: z.number().int().min(1).max(65535).default(47310),
  acp: acpSchema,
  hub: hubSchema,
  telegram: telegramSchema,
  notifications: notificationsSchema,
  voice: voiceSchema,
  models: modelsSchema,
  runtime: runtimeSchema,
  execution: executionSchema,
  guardrails: guardrailsSchema,
  skills: skillsSchema,
  hooks: hooksSchema,
  memory: memorySchema,
  projects: z.array(projectSchema).default([]),
  cronJobs: z.array(cronJobSchema).default([]),
  mcpServers: mcpServerListSchema.default([]),
});

export type AppConfig = z.infer<typeof appConfigSchema>;
export type HubConfig = AppConfig["hub"];
export type GuardrailsConfig = AppConfig["guardrails"];

function unionStrings(base: ReadonlyArray<string>, extra?: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of base) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  if (extra !== undefined) {
    for (const item of extra) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * Merges a profile-level GuardrailsConfig with an optional per-project override.
 * - `mode` and `autoAllowReadInsideWorkspace` override when defined.
 * - All array fields are unioned & deduplicated preserving order so a project
 *   override can never remove a global `denyPatterns` (or approval) entry.
 * - `mcpPolicy` is shallow-merged with project entries taking precedence.
 */
export function mergeGuardrails(
  base: GuardrailsConfig,
  override?: ProjectGuardrailsOverride,
): GuardrailsConfig {
  if (override === undefined) {
    return {
      ...base,
      autoAllowSafeTools: [...base.autoAllowSafeTools],
      allowedReadPaths: [...base.allowedReadPaths],
      allowCommandPatterns: [...base.allowCommandPatterns],
      mcpPolicy: { ...base.mcpPolicy },
      requireApprovalPatterns: [...base.requireApprovalPatterns],
      denyPatterns: [...base.denyPatterns],
      supervisor: { ...base.supervisor },
    };
  }
  const mcpRank: Record<McpPermissionDecision, number> = { allow: 0, ask: 1, deny: 2 };
  const mergedMcpPolicy: Record<string, McpPermissionDecision> = { ...base.mcpPolicy };
  for (const [key, decision] of Object.entries(override.mcpPolicy ?? {})) {
    const existing = mergedMcpPolicy[key];
    // Monotonic merge: project overrides may tighten a global rule, never weaken deny -> ask/allow.
    if (existing === undefined || mcpRank[decision] >= mcpRank[existing]) {
      mergedMcpPolicy[key] = decision;
    }
  }
  return {
    mode: override.mode ?? base.mode,
    sandbox: base.sandbox === "os" || override.sandbox === "os" ? "os" : "off",
    autoAllowReadInsideWorkspace:
      override.autoAllowReadInsideWorkspace ?? base.autoAllowReadInsideWorkspace,
    autoAllowSafeTools: unionStrings(base.autoAllowSafeTools, override.autoAllowSafeTools),
    allowedReadPaths: unionStrings(base.allowedReadPaths, override.allowedReadPaths),
    allowCommandPatterns: unionStrings(base.allowCommandPatterns, override.allowCommandPatterns),
    mcpPolicy: mergedMcpPolicy,
    requireApprovalPatterns: unionStrings(
      base.requireApprovalPatterns,
      override.requireApprovalPatterns,
    ),
    denyPatterns: unionStrings(base.denyPatterns, override.denyPatterns),
    supervisor: {
      ...base.supervisor,
      ...(override.supervisor?.model !== undefined ? { model: override.supervisor.model } : {}),
      ...(override.supervisor?.timeoutSec !== undefined ? { timeoutSec: override.supervisor.timeoutSec } : {}),
    },
  };
}
export type SkillsConfig = AppConfig["skills"];
export type HooksConfig = AppConfig["hooks"];
export type MemoryConfig = AppConfig["memory"];
export type VoiceConfig = AppConfig["voice"];
export type ProjectConfig = AppConfig["projects"][number];

// ---------------------------------------------------------------------------
// .env parsing (safe dotenv)
// ---------------------------------------------------------------------------

/**
 * Parse dotenv-style content WITHOUT variable expansion.
 * - Trims lines, skips blank lines and `#` comments.
 * - Accepts an optional `export ` prefix.
 * - Strips matching surrounding single/double quotes.
 * - A non-comment line without `=` throws a ConfigError naming the 1-based line.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;

    let body = line;
    if (body.startsWith("export ")) {
      body = body.slice("export ".length).trimStart();
    }

    const eq = body.indexOf("=");
    const key = eq > 0 ? body.slice(0, eq).trim() : "";
    if (eq <= 0 || key.length === 0) {
      throw new ConfigError(`Invalid .env line ${i + 1}: expected KEY=VALUE, got "${line}"`);
    }

    let value = body.slice(eq + 1).trim();
    const quoted =
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2) ||
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2);
    if (quoted) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Secure file/dir helpers
// ---------------------------------------------------------------------------

function statOrNull(filePath: string): Stats | null {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Make sure `filePath` exists and is private (0600).
 * - Missing file: created with `defaultContent` and mode 0600.
 * - Existing file: content is NEVER overwritten; if group/other bits are set,
 *   permissions are tightened to 0600.
 */
export function ensureSecureFile(filePath: string, defaultContent: string): void {
  const existing = statOrNull(filePath);
  if (existing !== null) {
    if ((existing.mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
    }
    return;
  }
  try {
    // Exclusive create ("wx"): never clobbers a concurrently created file.
    writeFileSync(filePath, defaultContent, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = statOrNull(filePath);
      if (raced !== null && (raced.mode & 0o077) !== 0) {
        chmodSync(filePath, 0o600);
      }
      return;
    }
    throw err;
  }
}

/**
 * Create the standard user directory layout under `homeDir`:
 *   homeDir/, workflows/, scripts/, logs/, skills/, inbox/, hooks/
 * plus a 0600 `.env` (empty) and a 0600 `daemon.token` holding a random
 * 64-hex-char token. Safe to call repeatedly (existing content is kept).
 */
export function ensureUserDirs(homeDir: string = defaultHomeDir()): void {
  mkdirSync(homeDir, { recursive: true });
  for (const sub of ["workflows", "scripts", "logs", "tmp"]) {
    mkdirSync(path.join(homeDir, sub), { recursive: true });
  }
  // The skills dir holds learned procedures and telemetry: create it private
  // (0700). Only this directory is tightened — the pre-existing dirs keep
  // their historical mode so users without skills see no change.
  const skillsDir = path.join(homeDir, "skills");
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  // The inbox holds files received from Telegram (spec §3.4): private like
  // skills/, and a loose pre-existing one is tightened to 0700 too.
  const inboxDir = path.join(homeDir, "inbox");
  mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  // The hooks dir holds user-owned lifecycle event executables (chat-ops spec
  // §6): private like inbox/, and a loose pre-existing one is tightened to
  // 0700 at the end too.
  const hooksDir = path.join(homeDir, "hooks");
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  ensureSecureFile(path.join(homeDir, ".env"), "");
  // Always pass through ensureSecureFile: it keeps existing content but
  // tightens permissions on a pre-existing token created with loose modes.
  const tokenPath = path.join(homeDir, "daemon.token");
  ensureSecureFile(tokenPath, randomBytes(32).toString("hex"));

  // Tighten a pre-existing skills directory with group/other bits to 0700
  // (same spirit as the token tightening above).
  const skillsStat = statOrNull(skillsDir);
  if (skillsStat !== null && skillsStat.isDirectory() && (skillsStat.mode & 0o077) !== 0) {
    chmodSync(skillsDir, 0o700);
  }
  const inboxStat = statOrNull(inboxDir);
  if (inboxStat !== null && inboxStat.isDirectory() && (inboxStat.mode & 0o077) !== 0) {
    chmodSync(inboxDir, 0o700);
  }
  const hooksStat = statOrNull(hooksDir);
  if (hooksStat !== null && hooksStat.isDirectory() && (hooksStat.mode & 0o077) !== 0) {
    chmodSync(hooksDir, 0o700);
  }
}

// ---------------------------------------------------------------------------
// Config loading (read-only)
// ---------------------------------------------------------------------------

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const issuePath = issue.path.map((part) => String(part)).join(".");
      return `  - ${issuePath.length > 0 ? issuePath : "(root)"}: ${issue.message}`;
    })
    .join("\n");
}

/**
 * Reads `<homeDir>/daemon.token` independently of `.env` / `config.json`:
 * the non-empty trimmed content, or null when the file is missing or empty.
 * Shared by loadSecrets and by redaction fallbacks that must keep masking
 * DAEMON_TOKEN even while `.env` is malformed.
 */
export function readDaemonToken(homeDir: string): string | null {
  const tokenPath = path.join(homeDir, "daemon.token");
  if (statOrNull(tokenPath) === null) return null;
  const token = readFileSync(tokenPath, "utf8").trim();
  return token.length > 0 ? token : null;
}

/**
 * Secret values from `.env` + `daemon.token` WITHOUT validating config.json:
 * redaction must keep working while the config is broken (that is exactly when
 * `herald logs` / `herald doctor` are needed). Malformed .env still throws
 * ConfigError (from parseEnvFile); callers treat that as "no secrets" (or fall
 * back to readDaemonToken so DAEMON_TOKEN stays masked).
 */
export function loadSecrets(homeDir: string = defaultHomeDir()): Record<string, string> {
  const secrets: Record<string, string> = {};

  // Optional .env file: missing -> {}; malformed -> ConfigError (from parseEnvFile).
  const envPath = path.join(homeDir, ".env");
  if (statOrNull(envPath) !== null) {
    Object.assign(secrets, parseEnvFile(readFileSync(envPath, "utf8")));
  }

  // Optional daemon.token: non-empty trimmed content becomes DAEMON_TOKEN.
  const token = readDaemonToken(homeDir);
  if (token !== null) {
    secrets.DAEMON_TOKEN = token;
  }
  return secrets;
}

/**
 * Reads and JSON.parses `<homeDir>/config.json` WITHOUT validating:
 * - missing file -> ConfigError naming the path,
 * - invalid JSON -> ConfigError naming the path and the parse error.
 * Shared by `loadConfig` and `mutateConfig` (config-store) so both surface
 * exactly the same messages.
 */
export function readConfigData(homeDir: string): { data: unknown; configPath: string } {
  const configPath = path.join(homeDir, "config.json");
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    throw new ConfigError(`Config file not found: ${configPath}. Run herald init to create it.`);
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(
      `Invalid JSON in ${configPath}: ${(err as Error).message}. Run herald init to create a valid config.`,
    );
  }
  return { data, configPath };
}

/**
 * Validates parsed config data against `appConfigSchema`; throws a ConfigError
 * naming the file, the Zod issue paths, and a "herald init" hint. Shared by
 * `loadConfig` and `mutateConfig` (config-store).
 */
export function parseConfigData(data: unknown, configPath: string): AppConfig {
  const parsed = appConfigSchema.safeParse(data);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid config in ${configPath}:\n${formatIssues(parsed.error)}\nRun herald init to create a valid config.`,
    );
  }
  return parsed.data;
}

/**
 * Read-only load of the hub configuration:
 * - `<homeDir>/config.json`: required; missing file / invalid JSON / schema
 *   violations throw a ConfigError naming the file, the Zod issue paths, and
 *   a "herald init" hint. Creates nothing.
 * - `<homeDir>/daemon.token`: optional; non-empty trimmed content becomes
 *   `secrets.DAEMON_TOKEN`.
 */
export function loadConfig(
  homeDir: string = defaultHomeDir(),
): { config: AppConfig; secrets: Record<string, string>; homeDir: string } {
  const { data, configPath } = readConfigData(homeDir);
  return { config: parseConfigData(data, configPath), secrets: loadSecrets(homeDir), homeDir };
}
