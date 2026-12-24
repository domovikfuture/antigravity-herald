# herald — distribution: standalone binaries, GitHub Releases, npm, Linux systemd, Homebrew tap

Date: 2026-12-21. Status: approved by the maintainer (decisions in §9). Extends
`2026-12-17-agy-hub-release-design.md` (publication, release check, CI), which stays the
authority for the private→public snapshot path.

## 1. Naming decision (maintainer, 2026-12-21)

| Thing | Name |
|---|---|
| npm package | `antigravity-herald` (the searchable name: people look for "antigravity") |
| binary / command | `herald` (what people type; `herald daemon`, `herald task add`, `herald chat`) |
| GitHub repository | `domovikfuture/antigravity-herald` (renamed from `agy-hub`; GitHub redirects the old URL) |
| hub home / env / labels | `~/.herald`, `HERALD_*`, `com.herald.<profile>` |

Why: `agy-hub` collided with two same-named repositories and with the `agy --hub` mode of
the CLI itself; `agy` is not what newcomers search for; "herald" is the role of Hermes —
the messenger who carries orders out and reports back. The two-part name is the standard
npm pattern (`typescript` → `tsc`). Verified free: `antigravity-herald` on npm (E404), zero
exact-name repositories on GitHub, the existing npm `herald` package declares no `bin`.
Discoverability is carried by metadata, not only by the name: `keywords`
(antigravity, antigravity-cli, agy, hermes, agent orchestrator, kanban, telegram, cron,
acp, coding agents), GitHub topics (antigravity, agy, agent-orchestration, kanban,
telegram-bot, acp, coding-agents), and the README H1 with the one-line tagline.

## 2. Goals / Non-goals

Goals: install without cloning (`brew`, a downloaded binary, `npm i -g`); every release
produces its GitHub Release (notes from the CHANGELOG section) automatically; Linux users
get a systemd user unit with the same `service` verbs; nothing on the maintainer's machine
is required except the existing publish command.

Non-goals: Windows; a graphical installer; code signing as a prerequisite (it is a
conditional CI step); self-hosting the npm registry; changing `scripts/publish-snapshot.sh`
into a GitHub-specific tool.

## 3. Verified facts (as of `main` `2ede4e9`)

- Bun 1.4.0: `bun build --compile [--target=<bun-darwin-arm64|bun-darwin-x64|bun-linux-x64|bun-linux-arm64>]`
  produces a standalone executable (cross-compilation supported; `--help` lists `--compile`,
  `--compile-exec-argv`, `--compile-autoload-dotenv`). Not yet verified in this repo:
  `bun:sqlite` and the bundled `@agentclientprotocol/sdk` / `grammy` / `zod` inside a
  compiled executable — Task 43 verifies on this Mac before anything depends on it.
- `init` reads `examples/<name>.config.json`, `examples/workflows`, `examples/skills`
  relative to the CLI source (`src/cli.ts:302–319`, `path.resolve(import.meta.dir, "..",
  "examples", …)`) — in a compiled executable `import.meta.dir` does not exist on disk, so the
  examples must travel next to the binary and be resolved from the executable's directory.
- `service` is launchd-only: `src/service/launchd.ts` (`renderLaunchdPlist` 106,
  `installLaunchdService` 230, `uninstallLaunchdService` 270, `launchctlServiceAction` 312,
  `readLaunchdServiceState` 382, `createRedactingLaunchctlRunner` 176); the plist's
  `ProgramArguments` are `<bun> run <cli.ts> daemon --home <hub home>` (`LaunchdPlistOptions`
  carries `bunPath` + the CLI path); the CLI dispatch is in `src/cli.ts` (~3016).
- `package.json`: name `agy-hub`, `bin.agy-hub = src/cli.ts`, `engines.bun >= 1.4`, no
  `files`, no `keywords`. README Install: "From source (no npm package yet)".
- CI: `.github/workflows/ci.yml` — push + pull_request, ubuntu-latest, setup-bun, install,
  `bun test`, both `tsc` lines, no secrets. No release workflow exists; `gh release list`
  on the public repository is empty.
- Release commit subjects are `herald <version> — <headline>`; the headline and the whole
  section body are extractable with the awk rule in `scripts/publish-snapshot.sh`.
- `xcrun notarytool` exists on the maintainer's Mac; the keychain has no code-signing
  identity (no Apple Developer Program certificate yet).
- Homebrew core has no `herald` formula; the npm `herald` package (0.0.1) has no `bin`.

## 4. Design

### 4.1 Standalone executable (Task 43)

- `src/paths.ts`: `isStandalone()` — true when `process.execPath`'s basename is not `bun`
  (in a compiled executable Bun points `process.execPath` at the executable itself); pure
  helper `detectStandalone(execPath)` for unit tests; `resolveExamplesDir({ execPath,
  sourceDir, exists })` → `HERALD_EXAMPLES_DIR` when set; else in source mode
  `<sourceDir>/../examples`; else in standalone mode the first existing of
  `<exe dir>/examples` and `<exe dir>/../share/herald/examples`; `examplesDir()` wraps it.
  `init` uses `examplesDir()` instead of `import.meta.dir`-relative paths.
- `src/service/command.ts`: `ServiceCommand = { program: string; args: string[] }` and
  `serviceCommandFor({ bunPath, cliPath, hubHomeDir })` → source: `{ program: bunPath,
  args: ["run", cliPath, "daemon", "--home", hubHomeDir] }`; standalone: `{ program:
  process.execPath, args: ["daemon", "--home", hubHomeDir] }`. `LaunchdPlistOptions` gains
  `command?: ServiceCommand` (falls back to `bunPath` + CLI path — existing plist tests
  unchanged).
- `scripts/build-binary.sh [--target <t>] [--out <dir>]`: `bun build --compile --minify
  --target <t> --outfile <dir>/herald src/cli.ts`, then copies `examples/`, `README.md`,
  `LICENSE`, `CHANGELOG.md` next to it and prints the file list and size. Default target =
  the native one.
- Verification (Task 43, on this Mac, before the handoff): build; `./herald --version`
  prints the package version; `./herald init --home <tmp> --template personal-direct
  --non-interactive` succeeds from a directory that contains only the built files (proves
  the examples resolution); `./herald doctor --home <tmp>` → 0 failed and `hub.db` is
  created (proves `bun:sqlite`); `./herald service print` renders a plist whose
  `ProgramArguments` is the binary (proves `isStandalone()`).

### 4.2 GitHub Release in CI — `.github/workflows/release.yml` (Task 44)

Trigger `on: push: tags: ["v*"]`. Permissions `contents: write`. Jobs:

1. `gates` — the `ci.yml` steps, plus `test "${GITHUB_REF_NAME}" = "v$(jq -r .version package.json)"`.
2. `build` — matrix `{ runner: macos-latest, target: bun-darwin-arm64, asset: darwin-arm64 }`,
   `{ macos-15-intel, bun-darwin-x64, darwin-x64 }`, `{ ubuntu-latest, bun-linux-x64,
   linux-x64 }`, `{ ubuntu-24.04-arm, bun-linux-arm64, linux-arm64 }` (labels: use the
   current equivalents from github.com/actions/runner-images if one is retired):
   `scripts/build-binary.sh --target <target>` → `./herald --version` smoke (native) →
   archive `herald-<asset>.zip` (darwin) / `herald-<asset>.tar.gz` (linux) of the directory
   `herald-<asset>/` → `actions/upload-artifact`.
3. `release` (needs gates + build; `macos-latest`): download the archives; **signing, only
   when `secrets.APPLE_CERTIFICATE_BASE64 != ''`** — import the p12 into a temporary
   keychain, for each darwin zip: unzip, `codesign --force --options runtime --timestamp
   --sign "$APPLE_SIGNING_IDENTITY" herald`, zip, `xcrun notarytool submit --wait`, keep the
   notarized zip; then `shasum -a 256 herald-*.{zip,tar.gz} > SHA256SUMS`;
   `scripts/release-notes.sh "${GITHUB_REF_NAME#v}" > notes.md`;
   `gh release create "$GITHUB_REF_NAME" --title "herald <version> — <headline>" --notes-file
   notes.md herald-* SHA256SUMS`. The title reuses the commit subject rule
   (`scripts/release-notes.sh --subject <version>` prints `herald <version> — <headline>`).
   Secrets (all optional, maintainer-provided): `APPLE_CERTIFICATE_BASE64`,
   `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_TEAM_ID`, `APPLE_ID`,
   `APPLE_APP_SPECIFIC_PASSWORD`. Without them the release is published unsigned with
   checksums, and the README's Install section says how to pass Gatekeeper
   (`xattr -d com.apple.quarantine`) for a directly downloaded zip.
- `scripts/release-notes.sh` (bash 3.2, same awk conventions as the publish script):
  `--subject <version>` prints the commit subject; `<version>` prints the section body
  (after the heading, up to the next `## [`, trailing blank lines dropped); exit 1 when the
  version has no section.

### 4.3 npm — `antigravity-herald` (Task 45)

- `package.json`: `"files": ["src", "examples", "README.md", "LICENSE", "CHANGELOG.md"]`
  (tests, docs, scripts stay out), `"keywords": [...]`, `bin: { herald: "src/cli.ts" }`
  (`src/cli.ts` keeps its `#!/usr/bin/env bun` line — the card verifies it).
- `release.yml` job `npm` (needs gates; parallel to `release`): `bun install
  --frozen-lockfile` → `bun pm pack` (file list printed) → `actions/setup-node` (Node 24,
  `registry-url: https://registry.npmjs.org`) → `npm publish --access public --provenance`
  with `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}` (a granular access token with publish
  permission on the package bypasses the OTP prompt). Manual fallback (README, Maintainers):
  `bun pm pack && npm publish --access public` from a clean `main`.
- README Install gains: Homebrew → prebuilt archive → npm → source, each with its
  prerequisite (`agy` CLI signed in, Node ≥ 24, Bun for the npm/source paths).

### 4.4 Linux systemd user unit (Task 46)

- `src/service/systemd.ts`: `renderSystemdUnit(opts)` (golden text below),
  `systemdUnitPath(osHomeDir, profile)` = `${XDG_CONFIG_HOME:-~/.config}/systemd/user/herald-<profile>.service`,
  `createRedactingSystemctlRunner` (mirrors the launchctl one), `installSystemdService`
  (write, `systemctl --user daemon-reload`, `systemctl --user enable --now`), `uninstallSystemdService`
  (`disable --now`, remove the file, `daemon-reload`), `systemctlServiceAction`
  (start/stop/restart), `readSystemdServiceState` (`is-enabled`, `is-active`, `show -p
  MainPID --value`) → the same `{ state, installed, loaded, running, pid }` shape as launchd.
- Unit text (pinned):
  ```
  [Unit]
  Description=herald daemon (profile: <profile>)
  After=network-online.target
  Wants=network-online.target

  [Service]
  ExecStart=<program> <args…>            # from ServiceCommand — the standalone binary or <bun> run <cli.ts>
  Environment=PATH=<dir of bun>:<dir of node 24 if resolved>:/usr/local/bin:/usr/bin:/bin
  Restart=on-failure
  RestartSec=5

  [Install]
  WantedBy=default.target
  ```
- CLI: `service install|uninstall|start|stop|restart|status [--profile <p>] [--init launchd|systemd]`;
  the default init is `launchd` on macOS and `systemd` on Linux; `--init` overrides for
  `install`/`print`; `service print [--init …]` renders to stdout without writing;
  actions that need the platform tool refuse with the fix when it is missing
  (`systemctl --user` not found on macOS). Doctor: on Linux the launchd check is replaced
  by the systemd state (`not-installed` / `stopped` / `running` / `loaded-not-running`).
- Tests drive a fake `systemctl` on `PATH` (as the launchd tests do with `launchctl`);
  the unit text, the path and the command lines are pinned.

### 4.5 Homebrew tap — `domovikfuture/homebrew-tap`, formula `herald` (Task 47)

- `scripts/render-formula.ts --version <v> --darwin-arm64 <sha256> --darwin-x64 <sha256>
  --linux-arm64 <sha256> --linux-x64 <sha256>` prints `Formula/herald.rb` from
  `scripts/herald.rb.tmpl`: `url` per platform
  (`https://github.com/domovikfuture/antigravity-herald/releases/download/v<version>/herald-<asset>.<zip|tar.gz>`),
  `sha256`, `def install; bin.install "herald"; (share/"herald").install "examples"; end`,
  `test do assert_match version.to_s, shell_output("#{bin}/herald --version") end`,
  `caveats` naming the runtime prerequisites (`agy` CLI signed in, Node ≥ 24).
  `resolveExamplesDir` finds `<bin>/../share/herald/examples` from the Cellar.
- `release.yml` job `tap` (needs release): `actions/checkout` of the tap with
  `${{ secrets.HOMEBREW_TAP_TOKEN }}`; download the four archives from the release;
  `shasum -a 256`; `bun run scripts/render-formula.ts …` → `Formula/herald.rb`; commit
  `herald <version>`; push. The tap repository itself is created by the maintainer
  (§6). Verified in the card by rendering the formula with fixture checksums and running
  `brew audit`? — no: offline, pin the rendered text.
- Unsigned macOS binaries via Homebrew: Homebrew downloads with curl, which does not set
  the quarantine attribute, so Gatekeeper does not block a formula-installed binary — the
  Task 43 handoff records the verification on this Mac (download → `brew install` from a
  local tap → `herald --version`).

## 5. Order of the chain

Task 43 (standalone spike + helpers) → 44 (release workflow + notes script) → 45 (npm) →
46 (systemd) → 47 (Homebrew tap). All sequential: each touches README, CHANGELOG and
`release.yml` (44/45/47). If Task 43 finds a compiled executable non-viable (sqlite or
bundling), Tasks 44 and 47 drop their binary parts (44 keeps the GitHub Release with notes;
47 is cancelled) and the handoff says so.

## 6. Maintainer setup (outside the repository; the hub session helps)

- Tap: `gh repo create domovikfuture/homebrew-tap --public` (+ README); a fine-grained PAT
  with Contents: read/write on that repository only → secret `HOMEBREW_TAP_TOKEN` in
  `antigravity-herald`.
- npm: an account; a granular access token (publish permission, bypasses 2FA) → secret
  `NPM_TOKEN`. Claim the name with the first release.
- Signing (optional, later): Apple Developer Program → "Developer ID Application"
  certificate (p12) → the six `APPLE_*` secrets; until then releases are unsigned with
  checksums.
- After the rename: `gh repo edit` description + topics (hub session).

## 7. Failure modes

| Situation | Behaviour |
|---|---|
| tag ≠ package.json version | `gates` fails; nothing is built or published |
| a build target fails | `release` does not run (needs all four); re-run the workflow |
| signing secrets absent | unsigned release + `SHA256SUMS`; README documents the Gatekeeper bypass |
| notarization fails | `release` fails after the tag was pushed; no Release object; fix secrets, re-run the job |
| `NPM_TOKEN` missing/invalid | `npm` job fails; the git release exists; re-run the job alone |
| tap token lacks permission | `tap` job fails; release + package exist; re-run the job alone |
| `init` from a standalone binary without `examples/` next to it | clear error naming the expected directory |
| `service install --init systemd` on a Mac without `systemctl` | the unit file is written and `print` works; actions refuse with the fix |
| `memory`/`cron` unrelated | unchanged |

## 8. Tests

- `src/paths.ts`: `detectStandalone` (`bun`, `bun-debug` → false; `herald` → true);
  `resolveExamplesDir` for the source layout, the standalone `examples/` layout, the
  Homebrew `share/herald/examples` layout, the env override, none found → the error.
- `src/service/command.ts`: source and standalone `ServiceCommand`; plist `ProgramArguments`
  unchanged for the source path, the binary for the standalone path.
- `src/service/systemd.ts`: golden unit text (source + standalone, PATH line), unit path,
  install/uninstall/action command lines with a fake `systemctl`, state parsing, doctor on
  Linux.
- `scripts/release-notes.sh`: `--subject` and body on a fixture CHANGELOG (lead line,
  `###` groups, next section boundary); missing version → exit 1.
- `scripts/render-formula.ts`: golden formula text with fixture checksums.
- `package.json`: `files` includes `src`, `examples`, the bin file; `keywords` present; the
  bin has a `bun` shebang.
- `release.yml` pins: triggers on tags only; `permissions: contents: write`; the signing
  step is conditional on the secrets; `ci.yml` keeps its "no secrets" pin.

## 9. Decisions (maintainer, 2026-12-21)

- GitHub Releases come from CI on tag push (not from the local script).
- Binaries are built in CI for four targets; signing is wired now and activates when the
  secrets exist; until then unsigned + checksums.
- The Homebrew tap is updated automatically from CI with a tap token.
- npm name unscoped `antigravity-herald`, binary `herald`; npm publish runs in CI with
  provenance (consistent with "automatic"), with the manual command as a fallback.
- Name: `antigravity-herald` / `herald` (§1).

## 10. Out of scope

Windows; Apple notarization as a requirement; a `.dmg`; `brew` core submission (a tap is
enough until there is demand); other registries (Bun's, GitHub Packages).
