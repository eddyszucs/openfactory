# Codex adapter plan

Drafted 2026-12-13. Host facts in sections 3 and 8 were read directly from the Codex hooks and
MCP documentation on 2026-12-13 (`learn.chatgpt.com/docs/hooks.md`,
`learn.chatgpt.com/docs/extend/mcp.md`). Facts marked **Reported** come from secondary research
against the Codex docs and the `openai/codex` repository and were not re-read here. Facts marked
**Open** need a spike before implementation. See section 20.

The companion document is `documents/claude-adapter-plan.md`. Both adapters share one host process
design (section 5); only the thin clients differ.

## 1. Scope

Build an adapter that lets `src/core` run unchanged inside OpenAI Codex (the Codex CLI and its
app surfaces), the way `src/adapters/opencode-v2.ts` does for OpenCode V2.

In scope:

- Hook configuration that satisfies `CoreHost` and emits `Observed`
  (`src/core/types.ts:258-311`, `src/core/types.ts:321-370`).
- An MCP server that exposes the three factory tools.
- The same long-lived Node host process the Claude adapter uses.
- Packaging, tests and a phased delivery plan.

Out of scope: core semantics, the factory file format (OF-28), the trust rules (OF-25, OF-35),
and the OpenCode adapters.

## 2. Decision summary

| # | Decision | Choice | Why |
| - | -------- | ------ | --- |
| 1 | Where the core runs | The same long-lived Node host process as the Claude adapter, one per project | Evidence and traces are in-memory in the core (`src/core/openfactories.ts:98`), and hook processes are short-lived. Section 4. |
| 2 | Hook to host transport | Command hooks as thin clients over loopback HTTP, bearer token, discovery file | Fully under our control. `mcp_tool` hook handlers are the P0 alternative and may replace it. Section 5.2. |
| 3 | Model tools | MCP stdio server `openfactories` | Codex has no native tool-registration API for a third party. Section 9. |
| 4 | Context injection | `additionalContext` on `SessionStart`, `UserPromptSubmit`, `PreToolUse` and `PostToolUse`, plus `SessionStart` with `source: compact` | `PreModelRequest` and `PostModelRequest` are diagnostic only, so literal per-request injection is impossible. Section 8. |
| 5 | Turn end and reminders | `Stop` hook, with `decision: "block"` and the reminder as `reason` | A block continues the turn as a new user prompt, which is exactly the reminder path (OF-18, OF-19). Section 7.2. |
| 6 | `/factory` | A Codex prompt file that tells the model to call a `factory_command` MCP tool; output to the user through `systemMessage` on the matching `PostToolUse` | Codex prompts are static text and cannot run a program. Section 10. |
| 7 | Child sessions | A per-session child window opened by `SubagentStart` and closed by `SubagentStop`, plus a synthetic child id `<parent>#agent:<agentId>` from real `agent_id`; child events are recorded as delegated observations on the parent and child tools are refused | Shipped code uses `childSessionID(parentID, agentID)` in `src/adapters/codex/state.ts` because Codex hooks do carry a real `agent_id`. Section 11. |
| 8 | Session correlation for tool calls | Open-turn pinning from hook `turn_id`, with a newest-active-session fallback and an optional explicit `session` argument | The MCP server does not necessarily know which thread called it. Section 5.5. |

## 3. Host capability facts

### 3.1 Hooks (verified)

- Hook events: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `PreModelRequest`,
  `PostModelRequest`, `Stop`, `SubagentStart`, `SubagentStop`, `Interrupt`.
- Locations: `$CODEX_HOME/hooks.json` (default `~/.codex`, on Windows
  `%USERPROFILE%\.codex`), project `.codex/hooks.json` for trusted projects, system paths, an
  inline `[hooks]` table in `config.toml`, and plugin-bundled `hooks/hooks.json`. Plugin hooks
  get `PLUGIN_ROOT`, `PLUGIN_DATA`, `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA`.
- Codex hooks are designed to be compatible with Claude Code hooks.
- Trust: hooks are reviewed by hash through `/hooks`; `--dangerously-bypass-hook-trust` skips
  the review; managed hooks exist for organisations.
- Handler types: `command` and `mcp_tool`. A `prompt` or `agent` handler is parsed but skipped.
- Handler fields: `command`, `commandWindows` (also spelled `command_windows`), `timeout`
  (default 600 s; `SessionEnd` and `Interrupt` default to 1 s with a 3 s maximum),
  `statusMessage`, `additionalContextLimit` (default 2500; `0` passes everything), `async`
  (at most 8 background hooks per session; a background hook cannot block or rewrite, and its
  output is delivered at the next safe point).
- Common input fields: `session_id` (subagent hooks report the parent id), `transcript_path`,
  `cwd`, `hook_event_name`, `model`, `turn_id`, `permission_mode`.
- Output: `continue`, `stopReason`, `systemMessage`, `suppressOutput`; exit code `0` for
  success and `2` for a blocking decision. `additionalContext` is accepted by `SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `SubagentStart`.
- `Stop` with `decision: "block"` and a `reason` continues the turn with the reason as a new
  user prompt; `stop_hook_active` marks a stop hook that already blocked.
- `PostToolUse` with `decision: "block"` replaces the tool result with feedback.
- `PreToolUse` can deny a call or allow it with `updatedInput`; `PermissionRequest` can allow
  or deny.
- `PreModelRequest` and `PostModelRequest` are diagnostic: they cannot change the context.
- `SessionStart` with `source: compact` runs before the next model request after a compaction,
  including a mid-turn automatic compaction, and its `additionalContext` reaches that
  immediate continuation.
- Tool coverage: Bash (the `shell` tool and the unified `exec_command`), `apply_patch` (which
  matches Edit and Write), MCP tools, and other local function tools such as `update_plan` and
  `spawn_agent` (which matches Agent). Hosted tools such as web search are not covered.
- Large hook output is spilled: output over roughly 2500 tokens is written to
  `<temp_dir>/hook_outputs/<session_id>/<uuid>.txt` and replaced by a head and tail preview.
- `mcp_tool` handlers call a tool on an already-connected MCP server, run synchronously, and
  use the same trust review and output contract as a command hook. Input values are templates:
  `${field}` placeholders are filled from the event, objects and arrays are expanded
  recursively, and a placeholder that fills a whole value keeps its JSON type.

Exact key spellings must be re-checked against the hooks reference during P0, because the
surface is recent.

### 3.2 MCP servers (verified)

- stdio: `command`, `args`, `env`, `env_vars`, `cwd`. Streamable HTTP: `url`,
  `bearer_token_env_var`, `http_headers`, `env_http_headers`.
- `instructions` is read as server-wide guidance; its first 512 characters must be
  self-contained.
- Timeouts: 10 s startup and 60 s per tool call by default.
- `enabled_tools` and `disabled_tools` are static allow and deny lists.
- Lazy stdio startup and a `startup_readiness` setting exist as features.
- A project `.codex/config.toml` applies only in a trusted project. `codex mcp add` registers a
  server.
- A plugin manifest may bundle MCP servers; user configuration controls whether they are on and
  which tools are exposed.

### 3.3 Reported, not re-read here

- Config layering: managed config, CLI flags, profile, project `.codex/config.toml`, user
  `~/.codex/config.toml`, built-in defaults.
- `codex exec --json` emits item events (`agent_message`, `agent_reasoning`,
  `exec_command_begin`, `exec_command_end`, `mcp_tool_call_begin`, `mcp_tool_call_end`,
  `patch_apply_begin`, `patch_apply_end`, `token_count`, `task_complete`, `error`, `turn_diff`)
  and can resume a session.
- An app-server mode exposes a JSON-RPC surface with thread and turn ids.
- A TypeScript SDK exists with thread ids, streamed events and resume.
- Custom prompts live in `$CODEX_HOME/prompts/*.md`; skills exist alongside them.
- `notify` runs an external program on events; sandbox modes are `read-only`,
  `workspace-write` and `danger-full-access`.

## 4. Why a host process, again

The reasons are the same as in the Claude plan, and they bite harder here because every hook
runs in its own short-lived process:

1. The core imports `node:fs` and `node:path` and reads `process.platform` and `process.env`.
2. Evidence, the trace store, `forceFull` and the child maps are in-memory. Only
   `ledger/<sessionID>` and `trust` are persisted. OF-18 evaluates closing steps from the
   plugin's own event log and OF-23 mines the in-memory trace, so a stateless hook that
   re-instantiates the core per event cannot serve them.
3. `contextInjection` mutates state on every call (`src/core/openfactories.ts:631-663`), so
   calling it from several hooks in one turn spends the OF-12 budget faster than intended.
   The adapter must centralise the decision in the daemon (section 8.2).

## 5. Architecture

### 5.1 Process layout

```
Codex process
  |
  +-- hook processes (short-lived, one per event)
  |     openfactories-hook <event>      stdin: hook JSON
  |       -> POST http://127.0.0.1:<port>/hook/<event>   (bearer token)
  |       <- hook output JSON on stdout
  |
  +-- MCP stdio server (long-lived, started by Codex)
        openfactories-mcp
          tools: factory_step, factory_show, factory_brief, factory_command
          also hosts the daemon HTTP listener and writes the discovery file
          Openfactories core + file-backed storage + gitStatus sampler
```

One binary, three modes: `--daemon`, `--mcp` (stdio MCP, attaches to a running daemon or starts
one) and `--hook <event>` (one-shot client). Whichever starts first owns the core.

### 5.2 Transport

| Option | Mechanism | Status | Verdict |
| ------ | --------- | ------ | ------- |
| A | `mcp_tool` hook handlers calling a `hook` tool on our own MCP server | Handler type and templating verified; the exact mapping from a tool result to hook output is **Open**; `SessionEnd` does not support it; `SessionStart` may run before the server is connected | P0 candidate. No port, no discovery file, no sandbox question. |
| B | Command hooks posting to the loopback daemon | Everything needed is documented | Shipping default. Needs a discovery file and a token. |
| C | Stateless hooks re-instantiating the core per event | Possible in principle | Rejected: breaks OF-18 and OF-23 (section 4). |

Option B details:

- The hook process reads the discovery file, posts the event, prints the hook output and exits.
  If the file is missing or `GET /health` fails, the hook spawns a detached daemon and waits for
  readiness, with a short budget so it stays far inside the 1 s `SessionEnd` and `Interrupt`
  limits.
- Discovery file: `$PLUGIN_DATA/daemon.json` when the plugin-bundled layout is used, otherwise
  `$CODEX_HOME/openfactories/<project-hash>/daemon.json`. It holds `port`, `token`, `pid`,
  `project` and `startedAt`, written with owner-only permissions.
- The daemon binds `127.0.0.1` on an ephemeral port, takes a random bearer token, scrubs
  credential-shaped variables from its environment and passes an allowlist to child processes.
- Idle shutdown after 30 minutes without a hook or tool call.

### 5.3 Host API

Same endpoints as the Claude plan (`POST /event`, `/inject`, `/tool/<name>`, `/command`,
`/turn-end`, `/compaction`, `/forget`, `/pending-input`, `GET /health`), plus:

| Endpoint | Request | Response | Purpose |
| -------- | ------- | -------- | ------- |
| `POST /hook/<event>` | the raw hook JSON | hook output JSON | One call per hook, so the daemon decides the whole output, including `additionalContext`, `systemMessage` and `decision`. |
| `POST /mcp/<tool>` | tool input | `{ content, isError }` | Used by the MCP server mode. |

### 5.4 Hook output construction

The daemon builds the hook response, never the hook process. That keeps every policy decision
in one place and makes it testable without Codex.

### 5.5 Session correlation

The MCP server must know which session a model tool call belongs to. The hooks know
(`session_id`, `turn_id`, `cwd`); the MCP call may not. Resolution ladder:

1. **P0 check**: does an MCP tool call carry a thread or session id in `_meta` or in the
   request context? If yes, use it and stop here.
2. **Open-turn pinning**: hooks report `turn_id`. The daemon keeps a map from open turn to
   session, and a tool call that arrives while exactly one turn is open in this project
   resolves to that session. This is the normal case, because `PreToolUse` and `PostToolUse`
   fire around the same turn as the MCP call.
3. **Newest active session** for the daemon's project root, with activity in the last few
   seconds.
4. **Explicit argument**: all three tools accept an optional `session` argument. When more than
   one session is live and no turn is open, the tools return a structured error listing the
   candidates instead of guessing.

## 6. `CoreHost` mapping

| `CoreHost` member | Implementation |
| ----------------- | -------------- |
| `project.canonical` | `fs.realpathSync(projectDirectory)` in the daemon, from the hook `cwd`. |
| `project.directory` | The hook `cwd`. |
| `home` | `os.homedir()`, so the global library stays `~/.config/openfactories/factories`. |
| `builtinFactoriesDir` | The shipped `factories/` directory inside the package. |
| `now()` | `Date.now()`. |
| `log()` | Daemon stderr plus an optional JSONL log under the plugin data directory when debug is on. |
| `storage` | File-backed JSON, same layout as the Claude adapter: `ledger/<sessionID>.json` and `trust.json`, atomic writes, `scan` in lexicographic order for `/factory report` (OF-37). Root is section 13. |
| `vcsStatus()` | The core's own `gitStatus(projectRoot)` in the daemon, sampled on tool and shell events. |
| `isChildSession(id)` | `true` while a `SubagentStart` window is open for the session. |
| `parentSessionID(id)` | The session itself, because subagent hooks report the parent id. |
| `hasPendingInput(id)` | The flag set by `PermissionRequest` and cleared by the next `PostToolUse` or `Stop`, with a short time-to-live so a lost event cannot suppress the stop check forever. |
| `submitPrompt(id, text, delivery)` | Only at turn end, through `Stop` with `decision: "block"` and the text as `reason`. A mid-turn submission is not available; the daemon queues the text and delivers it on the next `Stop`. |
| `info(id, text)` | `systemMessage` on the `PostToolUse` that follows the `factory_command` call (section 10). Verify that `systemMessage` does not enter the model context. |
| `registryChanged()` | No-op in the MVP; used in P2 to regenerate skill files. |
| `form` | Not provided. The core's conversation fallback is used (OF-21). |
| `debug` | `OPENFACTORIES_DEBUG` from the hook or server environment. |

## 7. `Observed` mapping

### 7.1 Event table

| Hook | `Observed` | Fields |
| ---- | ---------- | ------ |
| `UserPromptSubmit` | `{ kind: "prompt", origin: "user" }` and `{ kind: "turn", phase: "start" }` | `text` from the prompt field. |
| `Stop` with a block reason | `{ kind: "prompt", origin: "plugin" }` | The daemon records the reminder text it returned, so the next `UserPromptSubmit` with the same text is classified as plugin origin. |
| `PreToolUse` | `{ kind: "tool", phase: "before" }`, plus `{ kind: "shell" }` for shell tools | `tool`, `callID` from `tool_use_id`, `paths`, `input`; `command` and `cwd` for shell tools. |
| `PostToolUse` | `{ kind: "tool", phase: "after" }`, plus `{ kind: "result" }` for shell tools | `status`, `output`, `exit`. |
| `PreCompact`, `PostCompact` | none | Calls `core.compaction(sessionID)`. |
| `Interrupt` | `{ kind: "turn", phase: "end", outcome: "interrupted" }` | Mirrors `src/adapters/opencode-v2.ts:543-546`. `turnEnd()` is **not** called. |
| `SubagentStart`, `SubagentStop` | none | Opens and closes the child window. |
| `PreModelRequest`, `PostModelRequest` | none | Diagnostics only: per-call counters for the trace and for `/factory why`. |
| `SessionStart` | none | `core.initialize()`, plus `turn start` when the source is a new prompt. |
| `SessionEnd` | none | `core.flush()`. The ledger stays on disk; there is no session-delete event. |

### 7.2 Turn end

`Stop` posts to the daemon, which calls `core.turnEnd(sessionID)`
(`src/core/openfactories.ts:672`). That call skips an interrupted turn, skips when
`hasPendingInput` is true, skips when no run is engaged, and otherwise returns a reminder at
most twice per run (OF-19).

- When a reminder is returned, the daemon answers `{ "decision": "block", "reason": <reminder> }`.
  Codex continues with the reason as a new user prompt, which is the submission the core asked
  for.
- When nothing is returned, the daemon answers `{}`. A stop hook that blocks unconditionally
  makes a `codex exec` run never finish.
- `stop_hook_active` is a second guard: when it is set, the daemon never blocks again in the
  same turn.

### 7.3 Tool name mapping

| Codex tool | `Observed.tool` | `paths` | Notes |
| ---------- | --------------- | ------- | ----- |
| `shell`, `exec_command` | `bash` | none | Also emits `shell` and `result`. `exec_command` is the unified exec form. |
| `apply_patch` | `apply_patch` | parsed from the patch header | Matches Edit and Write. |
| `update_plan` | `update_plan` | none | |
| `spawn_agent` | `task` | none | Opens a child window (section 11). |
| MCP tools | the exposed name | from the input when it has a path-like field | |
| `factory_*` on our own server | not observed | none | Excluded so a step report does not count itself. |
| Hosted tools (web search) | not observed | none | Not covered by hooks. |

## 8. Context injection (OF-10 to OF-13)

### 8.1 What is possible

`PreModelRequest` and `PostModelRequest` cannot change the context, so "the last system block of
every model call" (OF-10) cannot be implemented literally. The approximation is to attach the
block to every hook that runs before a model request and accepts `additionalContext`:

| Hook | Injection | Covers |
| ---- | --------- | ------ |
| `SessionStart` (`startup`, `resume`) | full block for every active factory | The start of a session. |
| `SessionStart` (`compact`) | full block, after `core.compaction()` | OF-13, including a mid-turn automatic compaction. |
| `UserPromptSubmit` | current block | OF-4: the next model call carries it. |
| `PreToolUse` | current block when it changed since the last injection | The first tool call of a turn. |
| `PostToolUse` | current block when the active set or a step changed | Mid-turn step changes. |
| `Stop` | reminder as a block reason | OF-18 and OF-19. |

### 8.2 Centralising the decision

The daemon decides, per hook, whether to attach the block, so the OF-12 budget is not spent by
several hooks in one turn:

- The daemon keeps the last injected fingerprint per session (active ids, step states, mode).
- It attaches the block only when the fingerprint changed, when a compaction happened, or when
  the last injection was more than one turn ago.
- `contextInjection` is therefore called at most once per change, not once per hook.

### 8.3 Size and the spill threshold

`additionalContextLimit` defaults to 2500 and output over roughly 2500 tokens is spilled to a
temp file with a head and tail preview, which would silently degrade the block. Mitigations:

- Set `additionalContextLimit` explicitly in the hook configuration, to `0` (pass everything)
  or to a value above the measured block size.
- Keep the core's `maxBlockTokens` default of 4000 in mind and measure a real factory; if the
  block still spills, lower `maxBlockTokens` for this adapter and rely on the core's digest
  degradation rather than on a truncated preview.
- P0 must measure the actual threshold with a full factory body.

## 9. Model tools (OF-16)

MCP server `openfactories` with four tools:

| Tool | Input | Core call |
| ---- | ----- | --------- |
| `factory_step` | `FactoryStepInput` | `core.factoryStep(input, sessionID)` |
| `factory_show` | `FactoryShowInput` | `core.factoryShow(input, sessionID)` |
| `factory_brief` | `FactoryShowInput` | `core.factoryBrief(input, sessionID)` |
| `factory_command` | `{ args: string, session?: string }` | `core.command(args, sessionID)` |

Notes:

- Tool naming as the model sees it, and the spelling used in `enabled_tools`, must be confirmed
  in P0.
- Tools cannot be hidden dynamically: `enabled_tools` and `disabled_tools` are static. The
  tools stay enabled and their descriptions state that they are only meaningful while a factory
  block is active. A call with no active factory returns a short error, not a crash.
- A child window rejects step recording (OF-14).
- The `instructions` field of the server config should carry one self-contained sentence in its
  first 512 characters, so the model knows the tools exist even when no block is active.

## 10. `/factory`

Codex prompts are static text and cannot run a program, so `/factory` is a prompt file plus a
tool:

- `prompts/factory.md`, installed into `$CODEX_HOME/prompts/`, with `$ARGUMENTS` passed through.
  Its body says: call `factory_command` with these arguments, then follow the result; do not
  invent a factory.
- The tool result carries `CommandResult`:
  - `prompt` becomes the text the model follows.
  - `output` for read-only subcommands (`report`, `why`, `show`, `list`) is returned to the
    model as "shown to the user, do not act on it", and the matching `PostToolUse` hook returns
    the full text as `systemMessage` so the user sees it without a turn (the `info()` path).
    Verify that `systemMessage` stays out of the model context.
  - `form` is not supported; the core's conversation fallback is used (OF-21). The tool result
    carries the interview prompt and the model asks the questions in conversation.

Deviation: `/factory <id>` no longer marks the factory pending and has the very next model call
carry it for free. One model call is spent on the tool call, and the block arrives in the tool
result. OF-4's intent holds; its literal acceptance criterion is met one call later.

## 11. Child sessions (OF-14)

Codex subagent hooks carry the real `agent_id`, so the shipped adapter derives a synthetic child
session id `<parent>#agent:<agentId>` (`childSessionID` in `src/adapters/codex/state.ts`) and
uses a per-session child window as a fallback:

- `SubagentStart` opens a child window for the session; `SubagentStop` closes it. The
  `spawn_agent` tool also opens one, in case the start hook is unavailable.
- Tool, shell and result events inside the window or under the synthetic child id are recorded
  on the parent session as delegated observations, which is what `factory_brief` needs.
- No injection happens while the window is open, so a child is never injected.
- Child prompts and turns never trigger or engage; child tool calls are refused.

## 12. Skills (OF-2, OF-28)

Reported: Codex reads skills from the Codex home and the project. No dynamic registration is
available, so the same options as the Claude plan apply:

| Option | Verdict |
| ------ | ------- |
| Static skills for the shipped factories | P2. |
| Generated skill files on `registryChanged`, with a collision check | P2, opt-in, because it writes into the user's project or Codex home. |
| None: injection plus `/factory` plus `factory_show` | MVP, the OF-30 degraded path. |

## 13. Storage, sandbox and trust (OF-25, OF-35, OF-15, OF-37)

- Storage root: `$CODEX_HOME/openfactories/<project-hash>/` by default, so the ledger survives
  a workspace wipe and several checkouts of the same project do not collide. A project-local
  `.codex/openfactories/` is the alternative when the user wants the ledger in the repo.
- Sandbox: in `read-only` the MCP server cannot write. The adapter must detect a write failure,
  fall back to in-memory ledgers for the session and warn once. Whether `$CODEX_HOME` is
  writable under `workspace-write` is **Open** and decides the default root.
- Trust: factory approvals live in our own `trust` key, keyed by the canonical project path,
  never in a repo file (OF-35). Hook trust (`/hooks`) and project trust are separate and do not
  grant factory trust.
- Writes are atomic (temp file plus rename), because hooks and the MCP server may run
  concurrently with a daemon restart.
- Retention: there is no session-delete event, so ledgers persist until the user removes them.
  A `/factory forget <session>` subcommand is P2.

## 14. Security (OF-26, OF-27)

- Hook commands run with the user's privileges outside the model sandbox. Keep them thin: read
  stdin, post to the daemon, print the response.
- The core never executes a command taken from a factory file (OF-26), and factory text stays
  fenced (OF-27). The adapter must not unwrap the envelope.
- The loopback channel is a local capability: bind `127.0.0.1` only, random bearer token,
  owner-only discovery file, 1 MiB body cap, strict validation of every field against the
  `Observed` shape, and no endpoint that executes a command or reads a path from a request body.
- The daemon scrubs credential-shaped variables from its own environment and passes an
  allowlist to child processes.
- Hook trust matters: an unreviewed hook is not run, and `--dangerously-bypass-hook-trust`
  disables the review. The install instructions must tell the user to review the hooks with
  `/hooks`.
- A repo `.codex/hooks.json` only loads in a trusted project, which is the right default for a
  third-party repository.

## 15. Windows

- Use `commandWindows` in the hook configuration so the command is not guessed. Prefer
  `node <script>` over an npm bin shim: a `.cmd` shim reintroduces `cmd.exe` quoting problems.
- Avoid paths with spaces in the hook command line. When the install path contains spaces, put
  the path in a small launcher file or in the plugin data directory and reference it from
  there.
- The daemon's own child processes go through `src/core/shell/shell.ts`, which already builds
  the `cmd.exe` command line by hand.
- Loopback HTTP works; no named pipes.
- `$CODEX_HOME` is `%USERPROFILE%\.codex` on Windows.

## 16. Fidelity matrix

| Requirement | OF | Mechanism | Fidelity | Note |
| ----------- | -- | --------- | -------- | ---- |
| Prompt observation | OF-5, OF-39 | `UserPromptSubmit` | Exact | |
| Tool before and after | OF-6 | `PreToolUse`, `PostToolUse` | Exact | Hosted tools are not covered. |
| Shell command, cwd, exit code | OF-6 | `PreToolUse` and `PostToolUse` for `shell` and `exec_command` | Approximated | Exit code field in `tool_response` is **Open**. |
| VCS dirty and branch | OF-6 | daemon `gitStatus` | Exact | |
| Injection as last system block on every model call | OF-10, OF-11 | `additionalContext` on four hooks | Approximated | Present after each prompt, tool call and compaction; not per request. |
| Full body then digest budget | OF-12 | daemon fingerprint, one injection per change | Approximated | Spent per change, not per request. |
| Full body after compaction | OF-13 | `PreCompact`, `PostCompact`, `SessionStart` with `source: compact` | Exact | Covers mid-turn automatic compaction. |
| Three model tools | OF-16 | MCP server | Exact | Cannot be hidden dynamically. |
| `/factory` command | OF-4, OF-20 | prompt file plus `factory_command` tool | Approximated | One extra model call; see section 10. |
| Skills registered per factory | OF-2 | none in the MVP | Unavailable | OF-30 path; P2 options in section 12. |
| Turn start, turn end, idle | OF-17 | `UserPromptSubmit`, `Stop` | Exact | |
| Interruption | OF-17 | `Interrupt` | Exact | |
| Pending input | OF-17 | `PermissionRequest` flag with a time-to-live | Approximated | |
| Evidence from the plugin's own log | OF-18 | daemon event log | Exact | Requires the long-lived process. |
| One reminder, at most two | OF-19 | `Stop` block plus `stop_hook_active` | Exact | Never block without a reminder. |
| Interview form | OF-21 | conversation fallback | Approximated | MCP elicitation support is **Open**. |
| Trace from the plugin's log | OF-23, OF-24 | in-memory trace in the daemon | Exact | Dropped when the daemon exits. |
| Trust by layer, no self-approval | OF-25, OF-35 | `trust` key in our storage | Exact | |
| Fenced factory text | OF-27 | core | Exact | |
| Portable factory file | OF-28 | unchanged | Exact | |
| Core imports nothing from a harness | OF-29 | `src/core` untouched | Exact | |
| Degradation without hooks | OF-30 | MCP tools and the prompt file | Exact | |
| Cross-session report | OF-37 | storage `scan` over `ledger/` | Exact | |
| Child sessions not injected | OF-14 | `SubagentStart` window | Approximated | Parent id only; per-child evidence is **Open**. |

## 17. Packaging and install

npm package `openfactories` gains two bins and a Codex plugin directory:

```
openfactories/
  bin/openfactories-mcp.js       stdio MCP server (attaches or starts the daemon)
  bin/openfactories-hook.js      one-shot hook client
  bin/openfactories-host.js      daemon
  codex/
    hooks/hooks.json             plugin-bundled hooks, when the plugin layout is used
    prompts/factory.md
```

User configuration snippet (`~/.codex/config.toml`), with the tool and hook spellings to be
confirmed in P0:

```toml
[mcp_servers.openfactories]
command = "node"
args = ["/path/to/openfactories/bin/openfactories-mcp.js"]
startup_timeout_sec = 10
tool_timeout_sec = 60
```

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/openfactories/bin/openfactories-hook.js UserPromptSubmit",
            "commandWindows": "node C:\\path\\to\\openfactories\\bin\\openfactories-hook.js UserPromptSubmit",
            "additionalContextLimit": 0,
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

`SessionEnd` and `Interrupt` need `timeout` at or below 3 s, and their handlers must never
spawn a daemon.

Install steps for the user: add the MCP server (`codex mcp add` or the config snippet), copy the
prompt file, add the hooks, then review them with `/hooks`.

## 18. Tests

| Layer | What it covers | How |
| ----- | -------------- | --- |
| Core | Unchanged | Existing `tests/` with `tests/helpers.ts`. |
| Hook client | stdin parsing, discovery file handling, daemon spawn fallback, output printing, exit codes, the 3 s budget for `SessionEnd` and `Interrupt` | `tests/codex-hook.test.ts`. |
| Hook policy | For each event: the `Observed` it produces, the injection decision, `Stop` blocking and `stop_hook_active`, the child window, the pending flag | `tests/codex-adapter.test.ts` against the daemon with a fake hook payload. |
| MCP server | Tool schemas, session resolution ladder, child rejection, `factory_command` routing | `tests/codex-mcp.test.ts` with an in-memory MCP transport. |
| Host | Shared with the Claude adapter | `tests/host.test.ts`. |
| Replay | Factory fixtures | Existing `openfactories check` replay stays host-neutral. |
| Live smoke | One real `codex exec` session: `/factory <id>`, one step, one verified closing step, one reminder | Manual, expensive, not in CI. |

## 19. Phased delivery

### P0: spikes

1. Exact hook configuration schema and key spellings (`commandWindows`, `additionalContextLimit`,
   `async`, `statusMessage`), and how a plugin bundles hooks.
2. `mcp_tool` handler: does a tool result map onto the full hook output contract, including
   `additionalContext` and `decision`? Does it work for `SessionStart`?
3. Hook payload fields: `tool_use_id`, `tool_input`, `tool_response` shape and exit code for
   `shell` and `exec_command`, `turn_id`, `permission_mode`, the `Stop` fields.
4. Does an MCP tool call carry a thread or session id?
5. Tool naming as the model sees it, and the `enabled_tools` spelling.
6. The `additionalContext` spill threshold with a full factory body, and the effect of
   `additionalContextLimit: 0`.
7. Does `systemMessage` stay out of the model context?
8. Is `$CODEX_HOME` writable under `workspace-write`, and is loopback reachable from a hook
   process under each sandbox mode?
9. Hook trust review flow with `/hooks`, and behaviour when a hook is not trusted.
10. Whether a subagent hook payload carries an agent id.
11. Prompt file format and `$ARGUMENTS` handling.
12. `codex exec` end to end with the hooks and the MCP server, to confirm a `Stop` block
    continues the turn and that a non-blocking `Stop` lets the run finish.

### P1: MVP

Daemon, hook client and MCP server with: prompt, tool before and after, shell and result, vcs,
turn start and end, interruption, `/factory <id>` and read-only subcommands, the three tools,
injection on `SessionStart`, `UserPromptSubmit` and `PostToolUse`, compaction handling, storage
and trust, the stop check with reminders. No forms, no skills, no report, child window only as
injection suppression.

### P2: parity

`/factory report` and `/factory why` through `systemMessage`, child evidence mirroring and
`factory_brief`, generated skills, `/factory forget`, MCP elicitation for the interview if it is
supported, idle shutdown tuning.

### P3: optional

Switch the transport to `mcp_tool` handlers if P0 confirms the contract, per-call diagnostics
from `PreModelRequest` and `PostModelRequest` in `/factory why`, organisation-wide managed
hooks.

### Core changes to consider separately

None are required for P1. Two are worth a review, each as its own change:

- An explicit child-session rejection in `factoryStep`, `factoryShow` and `factoryBrief`, if the
  core does not already refuse a child session.
- A hook for "the injection fingerprint changed", so the budget decision does not have to live
  in each adapter. Both adapters need it (section 8.2 and the Claude plan, section 8.2).

## 20. Open questions

| # | Question | How to verify |
| - | -------- | ------------- |
| 1 | Exact hook configuration schema and key spellings. | Spike 1, against the hooks reference. |
| 2 | `mcp_tool` output contract. | Spike 2. |
| 3 | `tool_response` shape and exit code for shell tools. | Spike 3. |
| 4 | Thread or session id on an MCP tool call. | Spike 4. |
| 5 | Tool naming and `enabled_tools` spelling. | Spike 5. |
| 6 | The `additionalContext` spill threshold. | Spike 6. |
| 7 | Does `systemMessage` enter the model context? | Spike 7. |
| 8 | Sandbox: `$CODEX_HOME` writability and loopback reachability from a hook. | Spike 8. |
| 9 | Does a subagent hook payload carry an agent id? | Spike 10. |
| 10 | Prompt file format, `$ARGUMENTS`, and whether skills replace prompts. | Spike 11. |
| 11 | MCP elicitation support. | Spike, only if P2 pursues it. |
| 12 | Is `codex exec --json` a usable end-to-end test oracle? | Spike 12. |
| 13 | Config layering and precedence for hooks and MCP servers. | Config reference. |
| 14 | What happens to a live run when the daemon restarts? | Read the ledger load path; `lastInterrupted` exists in the ledger shape, confirm who sets it. |

## 21. Sources

Read directly on 2026-12-13:

- `https://learn.chatgpt.com/docs/hooks.md`
- `https://learn.chatgpt.com/docs/extend/mcp.md`

Referenced for follow-up, not read here:

- `https://learn.chatgpt.com/docs/config.md`
- `https://learn.chatgpt.com/docs/exec.md`
- `https://learn.chatgpt.com/docs/advanced.md`
- `https://github.com/openai/codex`
