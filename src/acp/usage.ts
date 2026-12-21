// `agy usage` spawn shared by `agy-hub usage` (src/cli.ts) and the hub's
// `/usage` chat command (src/hub/orchestrator.ts): one implementation so both
// surfaces always use the same sanitized environment and output capture.

import { buildSafeAcpEnv } from "./env";

export interface AgyUsageResult {
  /** Exit code of `agy usage`. */
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs `agy <args>` (default: `agy usage`) with the sanitized child
 * environment (hub secret keys stripped, PATH prefixed with the newest
 * resolved Node >= 24 bin dir) and captures stdout + stderr concurrently.
 * A spawn failure (e.g. ENOENT) rejects; callers translate it into their own
 * user-facing error text.
 */
export async function runAgyUsage(args: string[] = ["usage"]): Promise<AgyUsageResult> {
  const proc = Bun.spawn(["agy", ...args], {
    env: buildSafeAcpEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}
