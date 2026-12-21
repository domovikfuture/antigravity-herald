// Atomic config.json rewrites (chat-ops spec §5.1).
//
// `mutateConfig` is the ONLY writer of `<homeDir>/config.json` shared by the
// chat-ops cron commands (`agy-hub cron add|remove|pause|resume`, `/loop`): the mutation happens on the
// RAW parsed object (unknown keys survive), the result is validated with the
// SAME schema path `loadConfig` uses, and only then is the file replaced by
// renaming a 0600 temp file over it (last writer wins). Any failure — a
// throwing mutator or an invalid result — surfaces before the first byte is
// written, so the on-disk config stays byte-identical and no `*.tmp` remains.

import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseConfigData, readConfigData, type AppConfig } from "./config";

/**
 * Atomically rewrites `<homeDir>/config.json` (chat-ops spec §5.1). `mutate`
 * receives the RAW parsed object (unknown keys survive) and may edit it in
 * place or return a replacement object. The result is validated with the SAME
 * schema path `loadConfig` uses BEFORE anything is written: an invalid result
 * (or a throwing `mutate`) throws and leaves the file byte-identical.
 * Write = temp file (mode 0o600, name `config.json.<random>.tmp`) in the same
 * directory, then `renameSync` over `config.json` (last writer wins). Returns
 * the validated AppConfig.
 */
export function mutateConfig(
  homeDir: string,
  mutate: (root: Record<string, unknown>) => Record<string, unknown> | void,
): AppConfig {
  const { data, configPath } = readConfigData(homeDir);

  // Mutate the raw object (or the replacement it returns). Whatever comes out
  // — including a non-object root from a non-object config file — is validated
  // below BEFORE any write, so garbage in the file surfaces as ConfigError.
  const isPlainRoot = data !== null && typeof data === "object" && !Array.isArray(data);
  const root = isPlainRoot ? (data as Record<string, unknown>) : null;
  let next: unknown;
  if (root !== null) {
    next = mutate(root) ?? root;
  } else {
    // Non-object root (array, string, number, null): there is nothing sensible
    // to mutate in place; validate the original data as-is so the caller gets
    // today's exact `Invalid config in <path>:` error and nothing is written.
    next = data;
  }
  const config = parseConfigData(next, configPath);

  const tmpPath = path.join(
    path.dirname(configPath),
    `config.json.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, configPath);
  } catch (err) {
    // Never leave a *.tmp behind.
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup; the original error below matters more.
    }
    throw err;
  }
  return config;
}
