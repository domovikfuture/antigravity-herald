# ACP Backend Configs

`herald` is built and verified end-to-end against **Antigravity CLI (`agy acp --stdio`)**. Because all agent communication speaks the standard [Agent Client Protocol](https://agentclientprotocol.com) (ACP over stdio JSON-RPC 2.0), you can point `acp.command` in `~/.herald/config.json` at another compatible ACP server or adapter.

## Compatibility matrix

| Backend | Status | `acp.command` | Example config |
| --- | --- | --- | --- |
| **Antigravity CLI (`agy`)** | **Verified** (first-class default) | `["agy", "acp", "--stdio"]` | default (`herald init`) |
| **OpenCode** | Experimental (community-tested via ACP) | `["opencode", "acp"]` | [opencode.config.json](opencode.config.json) |
| **Gemini CLI** | Experimental (community-tested via ACP) | `["gemini", "--acp"]` | [gemini-cli.config.json](gemini-cli.config.json) |
| **Claude Code** (ACP adapter) | Experimental (community-tested via ACP) | `["npx", "-y", "@agentclientprotocol/claude-agent-acp"]` | [claude-code-acp.config.json](claude-code-acp.config.json) |
| **Codex** (ACP adapter) | Experimental (community-tested via ACP) | `["npx", "-y", "@agentclientprotocol/codex-acp"]` | [codex-acp.config.json](codex-acp.config.json) |

## Notes

- **Leave `"models": {}` empty** when trying a non-`agy` backend so `herald` uses the backend's own default model instead of trying to send an Antigravity model ID through `session/set_config_option`.
- **Never pass `--dangerously-skip-permissions`** in `acp.command` — `herald` rejects it at config load time.
- **Test the handshake first:**
  ```bash
  cp examples/acp-backends/opencode.config.json ~/.herald/config.json
  # Edit projects[0].paths to your real repository path (absolute)
  herald doctor --json
  ```
- **Hit a quirk or confirmed one works?** Open an issue or PR on GitHub with your `herald doctor --json` output (secrets are automatically omitted/redacted) so we can update this compatibility table.
- **Auth env vars:** some adapters read credentials from environment variables (for example API keys placed in `~/.herald/.env`, chmod `0600`) or their own login session. Remember that `herald` strips unrelated secrets when spawning child processes.
