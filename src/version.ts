// Single source of truth for the hub's version string: printed by
// `herald --version`, carried on the `daemon_started` event hook payload and
// shared by the CLI and the daemon without an import cycle (cli imports daemon).
// The version is package.json's, read at load time, so a release bump never
// leaves a second copy to forget (the release check compares both).

// A JSON module import, not a runtime `readFileSync`: the bundler inlines it
// into a standalone executable (`bun build --compile`), where `import.meta.dir`
// is a virtual path and package.json does not exist on disk.

import packageJson from "../package.json" with { type: "json" };

export const CLI_NAME: string = packageJson.name ?? "antigravity-herald";
export const CLI_VERSION: string = packageJson.version ?? "0.0.0";
