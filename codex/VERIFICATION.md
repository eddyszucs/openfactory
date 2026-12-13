# Codex host facts verified on 2026-12-13

Host: Codex CLI **0.177.4** (Windows, npm `@openai/codex@latest`).

These facts were read from the installed binary's generated hook JSON schemas, the
`openai/codex` source, and a local end-to-end run with a mock Responses API. No paid model call
was made. The mock run exercises Codex's real hook runner, MCP client, approval path, tool router
and Stop continuation.

## Hooks

- Hooks are stable in 0.177.4; no `codex_hooks` feature flag is needed.
- All fourteen events exist: `PreModelRequest`, `PostModelRequest`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `SessionStart`, `SessionEnd`,
  `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`.
- `hooks.json` is `{ "hooks": { "SessionStart": [...], ... } }` with PascalCase event keys.
- A group is `{ "matcher"?: string, "hooks": [...] }`.
- A command handler is `{ "type": "command", "command": string, "commandWindows"?: string,
  "timeout"?: number, "async"?: boolean, "statusMessage"?: string, "onFailure"?: "continue" |
  "block", "includeWorkspaceRoots"?: boolean, "additionalContextLimit"?: number }`.
- `mcp_tool` handlers also exist: `{ "type": "mcp_tool", "server", "tool", "input", "timeout",
  "statusMessage", "onFailure", "includeWorkspaceRoots", "additionalContextLimit" }`.
  `SessionEnd` does not support `mcp_tool`.
- `SessionEnd` and `Interrupt` default to 1s and are capped at 3s.
- Hook output has `additionalProperties: false`. `additionalContext` is only accepted inside
  `hookSpecificOutput` (`{ hookEventName, additionalContext, ... }`), not at the top level.
- `Stop` and `SubagentStop` accept `decision: "block"` plus `reason`; `stop_hook_active` is set on
  the continuation.
- `SessionStart` sources are `startup`, `resume`, `clear`, `compact`, `fork`.
- `UserPromptSubmit` sees the **raw** user prompt in `codex exec` (for example `/factory coding`).
  Custom prompt files may expand in the interactive TUI, so the adapter's user-command gate
  accepts either the raw `/factory ...` text or the prompt-file marker plus the same arguments.
- `SubagentStart`, `SubagentStop`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and
  `PermissionRequest` can carry `agent_id` (and usually `agent_type`). The adapter uses
  `<parent>#agent:<agent_id>` as the child session id.
- `PreToolUse` and `PostToolUse` carry `tool_name`, `tool_input`, `tool_use_id`, `turn_id`,
  `workspace_cwd`, and (post) `tool_response`. The response is an arbitrary JSON value; the adapter
  reads `exit_code`/`exitCode`/`exit`/`code`, `stdout`, `stderr`, `output`, `content`, `text`,
  `result`, `message`, `is_error`/`isError`, and `success`/`ok`.
- `PreModelRequest`/`PostModelRequest` carry `request_id`, `attempt_number`, `thread_id`,
  `turn_id`, `kind` and usage/status. Their stdout is diagnostic only; they cannot change context.
- `additionalContextLimit: 0` disables spilling. The default is 2,500 tokens.

## MCP

- Codex groups a server's tools into a namespace tool:
  `{ "type": "namespace", "name": "mcp__openfactories", "tools": [...] }`.
- A model call uses the nested tool with a separate namespace field:
  `{ "type": "function_call", "namespace": "mcp__openfactories", "name": "factory_command",
  "arguments": "{\"args\":\"coding\"}" }`.
  Flattening it to `mcp__openfactories.factory_command` or `factory_command` is rejected.
- MCP tool calls have their own approval channel. `default_tools_approval_mode = "approve"`
  auto-approves; `auto` uses tool annotations; `prompt` asks every time. In `codex exec`,
  interactive approval is unavailable.
- `required = true` makes Codex start the server during session init, before `SessionStart` and
  `UserPromptSubmit` hooks. Without it, a short `codex exec` turn can reach the prompt hook before
  the MCP server/daemon exists.
- `env` and `cwd` under `[mcp_servers.<id>]` are passed to the stdio server. Use `env` for a
  non-default `CODEX_HOME` or `OPENFACTORIES_DATA_DIR`.
- Codex advertises `elicitation: { form: {}, url: {} }`. The server's `elicitation/create` request
  is accepted interactively; `codex exec` declines it, which the adapter turns into conversation
  questions.
- The MCP server can own the daemon in-process. This is the reliable Windows path because Codex
  waits for a command hook's process tree; a detached daemon child would keep the hook from
  completing.

## Skills, storage and sandbox

- Skills live under `$CODEX_HOME/skills/<name>/SKILL.md` with YAML `name` and `description`
  frontmatter. Generated Openfactories skills use `openfactories-<factory-id>` and a marker file.
- `$CODEX_HOME` (or an explicit `OPENFACTORIES_DATA_DIR`) is writable while the model sandbox is
  `read-only`; the hook and MCP processes run outside the model sandbox.
- Loopback HTTP from the hook client to the daemon worked under the default sandbox.
- Ledgers and trust are written by the daemon, not by the model sandbox.

## End-to-end smoke

```sh
npm run build
npm run test:codex:mock
```

The smoke starts a mock Responses server, configures temporary `CODEX_HOME` hooks and the MCP
server, and runs `codex exec`. It asserts the intent-triggered block in the first model request,
the explicit factory load through MCP, the Stop reminder, the continuation, the persisted ledger
and the generated skill. It does not need an API key or a model subscription.
