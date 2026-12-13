# Openfactories for Codex

This directory packages the Codex adapter: an MCP stdio server, one-shot hook clients and a
prompt file for `/factory`. The long-lived daemon owns the same `src/core` the OpenCode adapters
use, so evidence, the trace and the injection budget survive short-lived hook processes.

## Install

1. Install the package so `dist/bin/openfactories-*.js` exists.

   ```sh
   npm install -g openfactories
   ```

2. Register the MCP server. Copy `config.toml.example` into `~/.codex/config.toml` (on Windows
   `%USERPROFILE%\.codex\config.toml`) and replace the path with the absolute path to
   `dist/bin/openfactories-mcp.js`:

   ```toml
   [mcp_servers.openfactories]
   command = "node"
   args = ["C:/path/to/openfactories/dist/bin/openfactories-mcp.js"]
   startup_timeout_sec = 10
   tool_timeout_sec = 60
   ```

3. Add the hooks. Either install this directory as a Codex plugin (so `PLUGIN_ROOT` points at
   the package root) or copy the handler entries from `hooks/hooks.json` into
   `~/.codex/hooks.json`. Keep every event, including `SessionEnd` and `Interrupt` (both need a
   timeout at or below 3 seconds).

4. Copy `prompts/factory.md` into `~/.codex/prompts/factory.md`.

5. Review the hooks with `/hooks` in Codex. An unreviewed command hook does not run.
   `--dangerously-bypass-hook-trust` skips that review; do not use it for a normal install.

6. Start a session and run `/factory list`, then `/factory <id>`.

## How it fits together

```
Codex
  |
  +-- hook process (short-lived)
  |     openfactories-hook <Event>  < hook.json
  |       -> POST http://127.0.0.1:<port>/hook/<Event>
  |       <- hook output JSON on stdout
  |
  +-- MCP stdio server (long-lived, started by Codex)
        openfactories-mcp
          tools: factory_step, factory_show, factory_brief, factory_command
            -> attach to the project daemon, or start it
              openfactories-host (owns the core)
```

The daemon writes `daemon.json` under `$CODEX_HOME/openfactories/<project-hash>/` (or
`$PLUGIN_DATA/openfactories/<project-hash>/` when Codex provides plugin data). That directory
also holds `ledger/<sessionID>.json` and `trust.json`. The discovery file is owner-only, the
daemon binds `127.0.0.1` on an ephemeral port and every request needs its random bearer token.

## What is approximated

- Context is attached as `additionalContext` on `SessionStart`, `UserPromptSubmit`, `PreToolUse`
  and `PostToolUse`, not on every model request. Codex `PreModelRequest`/`PostModelRequest` are
  diagnostic only.
- `/factory` costs one model call: the prompt file asks the model to call `factory_command`, and
  the factory block arrives through the tool result and the following `PostToolUse`.
- Read-only command output reaches the user through `systemMessage`; the matching `PostToolUse`
  is the only place the daemon emits it. Completion and incomplete reports from the stop check
  ride on the `Stop` output's `systemMessage`, because there is no tool call to attach them to.
- `stop_hook_active` never blocks twice and never spends a second reminder in the same
  continuation. The next real user prompt resumes the normal stop check.
- Subagent hooks report the parent session id, so a child is a suppression window rather than a
  synthetic child id. Tool and shell events inside the window are recorded as delegated evidence
  on the parent, and `factory_step`, `factory_show` and `factory_brief` refuse to act there.
- A session's ledger persists until the user removes it; there is no session-delete event.

## Environment

| Variable | Meaning |
| -------- | ------- |
| `CODEX_HOME` | Codex home. Defaults to `~/.codex` (`%USERPROFILE%\.codex` on Windows). |
| `PLUGIN_DATA` | Optional plugin data root; the adapter adds `openfactories/<project-hash>/`. |
| `OPENFACTORIES_DATA_DIR` | Explicit storage and discovery directory, mainly for tests. |
| `OPENFACTORIES_DEBUG=1` | Verbose daemon and hook-client logging on stderr. |
