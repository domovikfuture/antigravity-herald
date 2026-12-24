// Where the executable and its data live (distribution spec section 4.1).
//
// herald runs in one of two shapes:
// - source install: `bun run src/cli.ts`, so `process.execPath` is the Bun
//   runtime and `import.meta.dir` is the real `src/` directory;
// - standalone executable (`bun build --compile`, scripts/build-binary.sh): the
//   `herald` binary IS `process.execPath`, `import.meta.dir` is a virtual path
//   that does not exist on disk, and everything read at runtime must be found
//   next to the binary.
//
// Every logic path here receives its I/O (the executable path, the source dir,
// the existence probe, the env) as arguments, so it runs under tests without
// touching the process.

import { existsSync } from "node:fs";
import * as path from "node:path";

/** Environment variable that points herald at an examples directory, whatever the layout. */
export const EXAMPLES_DIR_ENV = "HERALD_EXAMPLES_DIR";

/** Basenames of the Bun runtime; any other executable running this code is the standalone binary. */
const BUN_BASENAMES: ReadonlySet<string> = new Set(["bun", "bun-debug"]);

/**
 * True when `execPath` is the standalone `herald` executable, false when it is
 * the Bun runtime (a source install). Decided by the basename only: `bun` and
 * `bun-debug` are the runtime, anything else (`herald`, versioned names) is
 * the compiled binary.
 */
export function detectStandalone(execPath: string): boolean {
  return !BUN_BASENAMES.has(path.basename(execPath));
}

/** `detectStandalone(process.execPath)`: is THIS process the standalone executable? */
export function isStandalone(): boolean {
  return detectStandalone(process.execPath);
}

export interface ExamplesDirInput {
  /** The executable running the code (`process.execPath`). */
  execPath: string;
  /** Directory of this module's source (`import.meta.dir`); the source layout is `<sourceDir>/../examples`. */
  sourceDir: string;
  /** Existence probe (`existsSync`); injected so the layout rules never touch the disk in tests. */
  exists: (candidate: string) => boolean;
  /** `HERALD_EXAMPLES_DIR`; a defined, non-blank value wins over both layouts. */
  envOverride?: string | undefined;
}

/**
 * Absolute path of the examples directory `herald init` reads
 * (`<name>.config.json`, `workflows/`, `skills/`):
 * 1. `HERALD_EXAMPLES_DIR` when set (resolved against the cwd, not probed);
 * 2. source install: `<sourceDir>/../examples` (the repository checkout);
 * 3. standalone executable: the first existing of `<exe dir>/examples` (the
 *    release archive layout) and `<exe dir>/../share/herald/examples` (the
 *    Homebrew / `bin` + `share` layout).
 * Throws an Error naming both standalone candidates when none exists — only
 * `init` needs the directory, so nothing else resolves it.
 */
export function resolveExamplesDir(input: ExamplesDirInput): string {
  const override = input.envOverride?.trim();
  if (override !== undefined && override.length > 0) {
    return path.resolve(override);
  }
  if (!detectStandalone(input.execPath)) {
    return path.resolve(input.sourceDir, "..", "examples");
  }
  const exeDir = path.dirname(input.execPath);
  const candidates = [
    path.resolve(exeDir, "examples"),
    path.resolve(exeDir, "..", "share", "herald", "examples"),
  ];
  const found = candidates.find((candidate) => input.exists(candidate));
  if (found === undefined) {
    throw new Error(
      `examples directory not found for ${input.execPath}: expected ${candidates[0]} or ${candidates[1]} ` +
        `(set ${EXAMPLES_DIR_ENV} to point at one)`,
    );
  }
  return found;
}

/**
 * `resolveExamplesDir` for this process: `process.execPath`, `import.meta.dir`
 * and `existsSync`, with the override read from `env` (default `process.env`).
 */
export function examplesDir(env: Record<string, string | undefined> = process.env): string {
  return resolveExamplesDir({
    execPath: process.execPath,
    sourceDir: import.meta.dir,
    exists: existsSync,
    envOverride: env[EXAMPLES_DIR_ENV],
  });
}
