// Telemetry for skills (spec §10): append-only `.usage.jsonl` events plus a
// derived snapshot `.usage.json` (a cache of the pure fold over the events).
// Appends are line-atomic (a single write including the trailing newline) and
// snapshot rewrites go through a temp file + rename in the same directory.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

export type UsageEventType =
  | "view"
  | "create"
  | "patch"
  | "archive"
  | "restore"
  | "pin"
  | "unpin"
  | "absorb"
  | "enable"
  | "disable";

export type UsageActor = "agent" | "user" | "curator";

export interface UsageEvent {
  ts: number;
  id: string;
  type: UsageEventType;
  by: UsageActor;
  detail?: string;
}

export interface UsageSkillState {
  viewCount: number;
  patchCount: number;
  createdAt: number | null;
  lastActivityAt: number | null;
  state: "active" | "archived";
  pinned: boolean;
  createdBy: "agent" | "user";
  absorbedInto: string | null;
  disabled: boolean;
}

export interface UsageSnapshot {
  version: 1;
  skills: Record<string, UsageSkillState>;
}

export type UsageEventInput = Omit<UsageEvent, "ts"> & { ts?: number };

const USAGE_TYPES: ReadonlySet<string> = new Set<UsageEventType>([
  "view",
  "create",
  "patch",
  "archive",
  "restore",
  "pin",
  "unpin",
  "absorb",
  "enable",
  "disable",
]);
const USAGE_ACTORS: ReadonlySet<string> = new Set<UsageActor>(["agent", "user", "curator"]);

export function usageEventsPath(homeDir: string): string {
  return path.join(homeDir, "skills", ".usage.jsonl");
}

export function usageSnapshotPath(homeDir: string): string {
  return path.join(homeDir, "skills", ".usage.json");
}

export function emptySnapshot(): UsageSnapshot {
  return { version: 1, skills: {} };
}

/** Shape validation for one event; used for corrupt-line skipping. */
export function parseUsageEvent(value: unknown): UsageEvent | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ts !== "number" || !Number.isFinite(record.ts)) return null;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.type !== "string" || !USAGE_TYPES.has(record.type)) return null;
  if (typeof record.by !== "string" || !USAGE_ACTORS.has(record.by)) return null;
  if (record.detail !== undefined && typeof record.detail !== "string") return null;
  const event: UsageEvent = {
    ts: record.ts,
    id: record.id,
    type: record.type as UsageEventType,
    by: record.by as UsageActor,
  };
  if (record.detail !== undefined) event.detail = record.detail;
  return event;
}

/**
 * Pure fold over the events into the snapshot. A stable ts-sorted copy is
 * folded; events rejected by parseUsageEvent are ignored. Keys are inserted in
 * first-seen (ts) order. Finally `disabled` mirrors the configured disabled
 * list: true when the events disabled it OR the list contains the id or the
 * bare name after the last `/`.
 */
export function foldUsage(events: readonly UsageEvent[], disabled: readonly string[] = []): UsageSnapshot {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  const skills: Record<string, UsageSkillState> = {};
  for (const candidate of sorted) {
    const event = parseUsageEvent(candidate);
    if (event === null) continue;
    let state = skills[event.id];
    if (state === undefined) {
      state = {
        viewCount: 0,
        patchCount: 0,
        createdAt: event.ts,
        lastActivityAt: event.ts,
        state: "active",
        pinned: false,
        createdBy: event.by === "user" ? "user" : "agent",
        absorbedInto: null,
        disabled: false,
      };
      skills[event.id] = state;
    }
    switch (event.type) {
      case "view":
        state.viewCount += 1;
        break;
      case "patch":
        state.patchCount += 1;
        break;
      case "pin":
        state.pinned = true;
        break;
      case "unpin":
        state.pinned = false;
        break;
      case "archive":
        state.state = "archived";
        break;
      case "restore":
        state.state = "active";
        break;
      case "absorb":
        state.absorbedInto = event.detail ?? null;
        break;
      case "disable":
        state.disabled = true;
        break;
      case "enable":
        state.disabled = false;
        break;
      case "create":
        break;
    }
    state.lastActivityAt = event.ts;
  }

  const trimmedDisabled = disabled.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (trimmedDisabled.length > 0) {
    for (const [id, state] of Object.entries(skills)) {
      const bareName = id.slice(id.lastIndexOf("/") + 1);
      if (trimmedDisabled.some((entry) => entry === id || entry === bareName)) {
        state.disabled = true;
      }
    }
  }
  return { version: 1, skills };
}

/** Never throws: a missing file yields no events; corrupt lines are counted. */
export function readUsageEvents(homeDir: string): { events: UsageEvent[]; corruptLines: number } {
  const events: UsageEvent[] = [];
  let corruptLines = 0;
  let raw: string;
  try {
    raw = readFileSync(usageEventsPath(homeDir), "utf8");
  } catch {
    return { events, corruptLines };
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const event = parseUsageEvent(JSON.parse(trimmed));
      if (event === null) {
        corruptLines += 1;
        continue;
      }
      events.push(event);
    } catch {
      corruptLines += 1;
    }
  }
  return { events, corruptLines };
}

/**
 * Append ONE event line atomically, then rewrite the snapshot from ALL events
 * read back from `.usage.jsonl` (temp file + rename in the same directory).
 */
export function recordUsage(homeDir: string, event: UsageEventInput, options?: { disabled?: readonly string[] }): UsageEvent {
  const full: UsageEvent =
    event.detail !== undefined
      ? { ts: event.ts ?? Date.now(), id: event.id, type: event.type, by: event.by, detail: event.detail }
      : { ts: event.ts ?? Date.now(), id: event.id, type: event.type, by: event.by };
  const eventsPath = usageEventsPath(homeDir);
  mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 });
  appendFileSync(eventsPath, `${JSON.stringify(full)}\n`, { mode: 0o600 });

  const { events } = readUsageEvents(homeDir);
  const snapshot = foldUsage(events, options?.disabled ?? []);
  const snapshotPath = usageSnapshotPath(homeDir);
  const tmpPath = path.join(
    path.dirname(snapshotPath),
    `.${path.basename(snapshotPath)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  writeFileSync(tmpPath, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
  renameSync(tmpPath, snapshotPath);
  return full;
}

/**
 * The cached `.usage.json` when it parses as a {version: 1, skills} object;
 * otherwise a fresh fold over the events file. Never throws.
 */
export function readUsage(homeDir: string): UsageSnapshot {
  let raw: string | null = null;
  try {
    raw = readFileSync(usageSnapshotPath(homeDir), "utf8");
  } catch {
    raw = null;
  }
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).version === 1 &&
        typeof (parsed as Record<string, unknown>).skills === "object" &&
        (parsed as Record<string, unknown>).skills !== null
      ) {
        return parsed as UsageSnapshot;
      }
    } catch {
      // fall through to the fold
    }
  }
  return foldUsage(readUsageEvents(homeDir).events);
}
