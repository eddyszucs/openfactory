# Openfactories for Codex

This directory packages the Codex adapter for Codex CLI **0.177.4+** (the release where
`hooks` is stable and exposes all fourteen hook events). It adds an MCP stdio server, one-shot
hook clients and a prompt file for `/factory`. The long-lived daemon owns the same `src/core` the
OpenCode adapters use, so evidence, the trace and the injection budget survive short-lived hook
processes. Host facts and the no-model smoke test are recorded in
[`VERIFICATION.md`](VERIFICATION.md).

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
   startup_timeout_sec = 20
   tool_timeout_sec = 60
   required = true
   ```

   The MCP server is long-lived and owns the daemon. It writes `daemon.json`, and the short-lived
   hooks attach to it. `required = true` makes Codex start it during session init, before
   `SessionStart` and `UserPromptSubmit` run; without it a `codex exec` turn can reach the prompt
   hook before the daemon exists. Remove `required` if you prefer the session to start without the
   daemon; the hooks then fail open and MCP tools report an install error. On Windows that is also
   why the hook client never spawns a daemon: Codex's hook runner waits for the hook's process
   tree, and a detached daemon child would keep the session from moving past `SessionStart`.

   For a non-interactive `codex exec` run, add `default_tools_approval_mode = "approve"` under the
   server table or pass `--dangerously-bypass-approvals-and-sandbox`. Interactive runs should keep
   the default `auto` (or `prompt`) so the user approves state-changing factory calls.

3. Add the hooks. For a user install, copy `hooks/hooks.user.example.json` to
   `~/.codex/hooks.json` and replace `C:/path/to/openfactories` (and the Windows
   `C:\\path\\to\\openfactories`) with the package path. For a plugin install, use
   `hooks/hooks.json`, which resolves `${PLUGIN_ROOT}`. Keep `SessionEnd` and `Interrupt` at a
   timeout of 3 seconds or less.

4. Copy `prompts/factory.md` to `~/.codex/prompts/factory.md`.

5. Review the hooks with `/hooks` in Codex. An unreviewed command hook does not run.
   `--dangerously-bypass-hook-trust` skips that review; use it only for automation that already
   vets the hook source.

6. Start a session and run `/factory list`, then `/factory <id>`.

## How it fits together

```
Codex
  |
  +-- MCP stdio server (long-lived, started by Codex)
  |     openfactories-mcp
  |       owns the daemon (or attaches to an existing one)
  |       tools: factory_step, factory_show, factory_brief, factory_command
  |
  +-- hook process (short-lived, one per event)
        openfactories-hook <Event>  < hook.json
          -> POST http://127.0.0.1:<port>/hook/<Event>
          <- hook output JSON on stdout
```

The daemon writes `daemon.json` under `$CODEX_HOME/openfactories/<project-hash>/`, or under
`$PLUGIN_DATA/openfactories/<project-hash>/` when Codex provides plugin data. `OPENFACTORIES_DATA_DIR`
overrides the directory; `OPENFACTORIES_CODEX_STATE=project` puts it in
`<project>/.codex/openfactories/` and writes a `.gitignore` there. The discovery file is owner-only,
the daemon binds `127.0.0.1` on an ephemeral port and every request needs its random bearer token.

## Hook mapping

| Hook | What it does |
| --- | --- |
| `SessionStart` | Loads the core, applies a pending compaction, injects the current block. `source: compact` resets the digest window. |
| `UserPromptSubmit` | Records the prompt and turn start, then injects the current block. |
| `PreToolUse` | Records the tool call; `shell`/`exec_command` also emit a shell event. |
| `PostToolUse` | Records the result; shell tools also emit a `result` event with the exit code. |
| `PermissionRequest` | Marks pending input so the stop check waits. |
| `PreCompact` / `PostCompact` | Requests a full-body injection at the next hook. |
| `Stop` | Runs the stop check. A reminder becomes `decision: "block"` with the reminder as `reason`. |
| `SubagentStart` / `SubagentStop` | Uses the real `agent_id` as `<parent>#agent:<id>`. Child tool events become delegated evidence; child prompts/turns and factory tools are rejected. |
| `Interrupt` | Records an interrupted turn and skips the stop check. |
| `SessionEnd` | Flushes ledgers; the ledger stays on disk. |
| `PreModelRequest` / `PostModelRequest` | Per-call diagnostics counted for `/factory why`. |

Hook output uses only the nested `hookSpecificOutput` (the 0.177 schemas set
`additionalProperties: false`). `additionalContextLimit` is `0` in the shipped hooks so the block
is not spilled to a temp file.

### `/factory`

Codex prompt files are static text. `prompts/factory.md` calls the `factory_command` MCP tool. An
explicit load returns the prompt **and** the rendered block directly in the tool result, so
`/factory <id>` works in one model call instead of waiting for a later hook. Read-only output
(`report`, `why`, `show`, `list`) is also returned as `systemMessage` on the matching `PostToolUse`,
so the user sees it without an extra turn.

`/factory` sees the raw user prompt. Commands that change trust or run state (`approve`, `revoke`,
`skip`, `off`, `forget`, `export`, `pause`, `resume`, `new`, `mine`) are rejected unless the
user's own prompt starts the matching `/factory` command. This stops the model from approving a
repo factory, skipping a closing check or deleting a ledger on its own. The skip guard also checks
the step number.

## Skills

Set `OPENFACTORIES_CODEX_SKILLS=1` (or pass `--skills` to `openfactories-host`) to write one
generated skill per usable, trusted factory under `$CODEX_HOME/skills/openfactories-<id>/SKILL.md`.
Generated directories carry a `.openfactories-generated` marker; a user directory with the same
name is never overwritten or removed. The registry change hook re-synchronises them.

## Environment

| Variable | Meaning |
| --- | --- |
| `CODEX_HOME` | Codex home. Defaults to `~/.codex` (`%USERPROFILE%\.codex` on Windows). Pass it to the MCP server with `env = { CODEX_HOME = "..." }` when you use a non-default home, otherwise hooks and the MCP server can resolve different data directories. |
| `PLUGIN_DATA` | Plugin data root. The adapter uses `PLUGIN_DATA/openfactories/<project-hash>/`. |
| `OPENFACTORIES_DATA_DIR` | Explicit discovery and storage directory. Set it in both the hook environment and the MCP server's `env` table. |
| `OPENFACTORIES_CODEX_STATE=project` | Store ledgers in `<project>/.codex/openfactories/` and keep them out of git. |
| `OPENFACTORIES_CODEX_SKILLS=1` | Generate Codex skills for usable, trusted factories. |
| `OPENFACTORIES_CODEX_SKILLS_DIR` | Override the generated skill root. |
| `OPENFACTORIES_ALLOW_WINDOWS_HOOK_SPAWN=1` | Re-enable the daemon-spawn fallback in a hook on Windows. Leave it off unless your Codex build no longer waits for the hook's process tree. |
| `OPENFACTORIES_LOG_FILE` | Append daemon and MCP diagnostics to a file instead of stderr. |
| `OPENFACTORIES_DEBUG=1` | Verbose hook, daemon and MCP logging. |

## What is still approximate

- The block is attached on `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and
  `SubagentStart`, not on every model request. `PreModelRequest`/`PostModelRequest` cannot change
  context.
- `Stop` reminders are the only mid-turn submission path. A turn that is already continuing from a
  stop block (`stop_hook_active`) never blocks again and does not spend another reminder. When the
  injection fingerprint changed, the block is prepended to the block reason so an intent or
  state-triggered run reaches the continuation.
- Completion and incomplete reports ride on the `Stop` output's `systemMessage`. It is treated as
  user-visible only; the adapter never depends on it for model context.
- Hosted tools such as web search are not covered by hooks.
- `/factory new` uses MCP elicitation when the client advertises it; otherwise it falls back to
  conversation questions.
- Custom prompts expand in the interactive TUI. `codex exec` treats `/factory ...` as literal
  text; use a direct instruction such as "run factory_command with args coding" or call the MCP
  tool in a non-interactive run.
- `factory_command` is state-changing, so Codex may ask the user before running it. That is
  intentional; `default_tools_approval_mode = "approve"` is only for trusted automation.
- The exact hook payload is verified against Codex 0.177.4. Older releases exposed only
  `SessionStart` and `Stop`; the adapter keeps handlers for the full event set but the shipped hooks
  file targets the current schema.
- Command hooks are the shipping transport. Codex also supports `mcp_tool` handlers, but the
  shipped configuration does not use them; organisation-managed hooks remain a deployment concern.
- `OPENFACTORIES_DATA_DIR` and a non-default `CODEX_HOME` must be passed to both the hook
  environment and the MCP server's `env` table, otherwise the two resolve different daemons.
