// Single source of truth for the hub's version string: printed by
// `agy-hub --version`, carried on the `daemon_started` event hook payload and
// shared by the CLI and the daemon without an import cycle (cli imports daemon).

export const CLI_VERSION = "0.1.0";
