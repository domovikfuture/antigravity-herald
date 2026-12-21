// Single source of truth for the hub's version string: printed by
// `agy-hub --version`, carried on the `daemon_started` event hook payload and
// shared by the CLI and the daemon without an import cycle (cli imports daemon).
// The version is package.json's, read at load time, so a release bump never
// leaves a second copy to forget (the release check compares both).

import { readFileSync } from "node:fs";
import { join } from "node:path";

interface PackageJson {
  name?: string;
  version?: string;
}

const packageJson = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as PackageJson;

export const CLI_NAME: string = packageJson.name ?? "agy-hub";
export const CLI_VERSION: string = packageJson.version ?? "0.0.0";
