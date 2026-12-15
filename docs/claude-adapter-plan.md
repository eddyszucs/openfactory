# Claude Code adapter plan

Drafted 2026-12-13. Host facts in sections 3 and 8 were read directly from the Claude Code
mods documentation on 2026-12-13 (`code.claude.com/docs/en/plugins/mods/*`). Facts marked
**Reported** come from secondary research against the same docs and the
`anthropics/claude-code` type declarations and were not re-read here. Facts marked **Open**
need a spike before implementation. See section 20.

## 1. Scope

Build an adapter that lets `src/core` run unchanged inside Claude Code, the way
`src/adapters/opencode-v2.ts` does for OpenCode V2.

In scope:

- A Claude Code plugin (a "mod") that satisfies `CoreHost` and emits `Observed`
  (`src/core/types.ts:258-311`, `src/core/types.ts:321-370`).
- A long-lived Node host process that owns the core instance.
- Packaging, tests and a phased delivery plan.

Out of scope:

- Any change to core semantics. If the core needs a change, it is listed in section 19 as a
  separate, reviewable item.
- The factory file format (OF-28) and the trust rules (OF-25, OF-35).
- The OpenCode V1 `server()` adapter, which stays as it is.

## 2. Decision summary

| # | Decision | Choice | Why |
| - | -------- | ------ | --- |
| 1 | Where the core runs | Long-lived Node host process, one per project | The core imports `node:fs` and `node:path` and keeps evidence and traces in memory. A mod has no Node APIs. Sections 4 and 5. |
| 2 | Mod to host transport | Loopback HTTP on `127.0.0.1`, random port, bearer token passed through `OPENFACTORIES_DAEMON_TOKEN` environment variable (never argv) | `$.process.run` and `$.http.fetch` are documented and Windows-safe; SEC-3 moved the token out of argv. `--token` remains accepted for manual launches. Section 5.2. |
| 3 | Model tools | Registered natively by the mod with `$.tool.register`, not over MCP | Avoids an MCP server for tools, avoids deferred tool discovery, and the handler can append text to its own result. Section 9. |
| 4 | Context injection | `prompt.section` hook returning `{ text, breakPromptCache: true }` on change; shipped adapter does not call `$.ui.invalidate('prompt.section')` (only `$.ui.invalidate('tool.offer')` is used) | Closest match to OF-10. Per-request refresh is impossible; section text persists in the conversation's system prompt. Optional `prompt.context` and `http.fetch` body rewriting paths exist behind options. Section 8. |
| 5 | Mid-turn step change | Append the re-rendered block to the `factory_step` tool result | A section change only lands on the next turn. A tool result lands on the next request. Section 8.3. |
| 6 | Turn end and reminders | `turn.complete` for the main conversation, then `$.prompt.submit` only when the core produced a reminder | Mirrors the OpenCode adapter's idle semantics and the two-reminder cap (OF-19). Section 7.2. |
| 7 | Child sessions | Synthetic session id `<sessionID>#agent:<agentId>`, reported as a child with the root as parent | Claude Code subagents share the session; the core needs a distinct id to mirror delegated evidence (OF-14). Section 11. |
| 8 | Skills | Not registered in the MVP; optional generated `.claude/skills/<id>/SKILL.md` in P2 | No dynamic skill registration is documented. OF-30 already defines the degraded path. Section 12. |

## 3. Host capability facts

### 3.1 Mods (verified)

- A mod is a plugin directory with `.claude-plugin/plugin.json`, `hooks/hooks.json` and a hooks
  module that exports `register(on, options)`. The module is an ES module and may be `.js`,
  `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts` or `.tsx`.
- `hooks/hooks.json` holds `modules` (an array with one path, relative to the file) and may also
  hold classic settings hooks under `hooks`.
- `types/index.d.ts` is required when the mod uses `$.state` or adds a namespace.
- `register` receives `on` and `options`. `options` carries the manifest's `userConfig` values
  with defaults filled in.
- The hooks module has **no Node.js APIs**: no `fs`, no timers, no `child_process`. Standard
  JavaScript and web APIs are available (`URL`, `TextEncoder`, `AbortController`,
  `crypto.subtle`). Everything else goes through the `$` mods API.
- `on(event, matcher?, hook)` registers a hook. The hook receives `($ , e, next)`. Call
  `next(e)` to continue, or return a result. A hook that fails is reported as a notice and
  Claude Code continues.
- Mods run unsandboxed with the user's privileges. They are skipped when `disableAllHooks` or
  `--safe-mode` is set. `allowManagedModsOnly` restricts which mods load.
- Where the built-in guard is loaded (Team and Enterprise logins), hooks on `classic.*` events
  and `settings.read` do not run for a user-installed mod; an administrator has to install the
  mod as the organization's.
- Mods run in the terminal, the Desktop Code tab, the VS Code panel, `claude -p` and the Agent
  SDK (hooks run, nothing is drawn), Remote Control, and cloud sessions when the plugin
  reaches them. They do not run in the Desktop WSL or SSH tab.

### 3.2 Events (verified)

| Event | Fields used by this adapter |
| ----- | --------------------------- |
| `tool.call` | `e.tool`, `e.command`, `e.file_path`, `e.agentId`; `next(e)` runs the permission check and the tool and resolves to a result with `deny` and `isError`. Fires for subagent calls too. |
| `tool.check` | `e.tool`, `e.input`, `e.isReadOnly`; a decision of `ask` shows the permission prompt. |
| `prompt.submit` | `e.text`, `e.context` (array; appended text is read only by Claude), `e.command` when the input came from a command. Return `{ drop }` to discard the prompt. |
| `prompt.section` | One section of the system prompt. Return `{ text }`, optionally `{ text, breakPromptCache: true }`. |
| `prompt.context` | The context sent with the first message. |
| `skill.prompt` | A skill's text, with `e.pluginName` and `e.path`. |
| `turn.start` | `e.turnId`, `e.agentId`. |
| `turn.step` | Fires for each model request, with `e.agentId`; an async generator hook that can change the model or answer without calling a model. |
| `turn.complete` | `e.isAborted`, `e.reason` (`answer`, `aborted`, `refusal`, `error`), `e.answer`, `e.durationMs`, `e.usage`, `e.agentId`. The main conversation may return `{ text }`. |
| `agent.spawn` | Fires before a subagent or agent-team teammate starts; `e.resume` is set for a resumed run. |
| `session.receive`, `session.send` | Session-level messages. |
| `settings.read`, `classic.*` | Settings and classic settings-hook events. |
| `http.fetch` | Also fires for Claude Code's own requests, marked by `next.origin` of `{ plugin: 'engine', tier: 'core' }`; `e.init.body` holds the uncompressed body. |

`tool.offer` and `prompt.attachment` are **Reported** from the type declarations; the reference
page confirms `$.ui.invalidate('tool.offer')` and a `{ isOffered, breakPromptCache: true }`
return value, which requires Claude Code v2.1.331 or later.

### 3.3 Mods API (verified)

- Tools: `$.tool.register({ name, description, inputSchema, isDeferred })` inside a
  `session.start` hook. The model sees `mcp__<plugin>__<name>`. Tool arguments are the fields
  of the event. A handler returns `{ result }` or `{ deny }`.
- Commands: `$.command.register({ name, description, argumentHint, immediate })` and a
  `command.run` hook. Return `{ text }` (Claude reads it), `{ text, isTextDisplayOnly: true }`
  (user only, v2.1.326 or later), `{ exitCode }` (for `claude -p`), or `{}` (nothing).
- Prompts: `$.prompt.submit({ text, asUser })` waits until Claude is idle, then starts a new
  turn. It rejects while a turn is waiting on the hook that calls it, and can be refused after
  an interruption, so a retry from `turn.complete` is needed.
- Interface: `$.ui.ask`, `$.ui.status`, `$.ui.toast`, `$.ui.log`, `$.ui.notify`,
  `$.ui.invalidate`, `$.ui.place`, `$.ui.open`.
- Sessions and agents: `$.session.messages()` (newest 4096 entries), `$.session.redact`,
  `$.session.send({ to: { sessionId | agentId }, text })`, `$.agent.list()`,
  `$.agent.spawn()`.
- System: `$.fs` (read and write, 4 MiB per file), `$.process.run` (argv only, no shell;
  30 s default, 10 min maximum; 4 MiB stdout and stderr), `$.process.spawn`, `$.process.open`
  (persistent process, v2.1.336 or later), `$.http.fetch`, `$.store` (4 MiB of JSON in total),
  `$.env`, `$.settings.read`, `$.mcp.call`, `$.usage()`, `$.clock` (`now`, `after`, `every`,
  `sleep`), `$.model.complete`, `$.model.fork`, `$.wasm.compile`.
- `$.fs.write` is not atomic. Data that several sessions change belongs in `$.store`, or in a
  file written by the host process with a temp file and a rename.
- CLI: `claude plugin validate` and `claude plugin test` (runs `*.test.ts` and `*.test.tsx`
  files next to the mod, 5 s per test unless the test sets `timeoutMs`).

### 3.4 Limits that shape the design (verified)

| Limit | Value | Consequence |
| ----- | ----- | ----------- |
| Hook execution time | 40 s on v2.1.339+, 10 s earlier | Every hook must finish well inside 10 s. The host call has to be a fast local round trip. |
| `.catch` handler | 15 s on v2.1.339+, 1 s earlier | Error reporting must be cheap. |
| `$.process.run` | 30 s default, 10 min max, 4 MiB output | Fine for git; never used for the event path. |
| `$.fs.read` and `$.fs.write` | 4 MiB per file | Ledgers are written by the host process, not the mod. |
| `$.http.fetch` | 4 MiB request and response, 30 s, 5 redirects | Sets the event payload cap. |
| `$.store` | 4 MiB of JSON in total | Too small and not scannable for ledgers. |
| Names | Letters, digits, `_` and `-`, up to 64 characters | `factory_step`, `factory_show`, `factory_brief`, `factory` are all valid. |
| Nesting | 28,000 levels for arguments, changed events and return values | Not a practical constraint. |
| Prompt cache | A changed section or tool list needs `breakPromptCache: true` and restarts the cache | Budget the number of invalidations (section 8). |

## 4. Why the core cannot run inside a mod

Three independent reasons, all from the code as it stands.

1. **Node APIs.** The core imports `node:fs` and `node:path`
   (`src/core/factory/registry.ts:1-2`, `src/core/check.ts:1`, `src/core/openfactories.ts:1`)
   and reads `process.platform` (`src/core/glob.ts:9`, `src/core/paths.ts:29`,
   `src/core/shell/shell.ts:56`) and `process.env` (`src/core/shell/shell.ts:37`). A mod's
   hooks module has none of these. It also depends on two npm packages, `yaml` and
   `picomatch`; whether a mod loader resolves `node_modules` imports is **Open**.
2. **In-memory state.** `Openfactories` keeps evidence (`src/core/openfactories.ts:98`),
   the trace store, `forceFull`, `lastVcs` and the child maps in memory. Only
   `ledger/<sessionID>` and `trust` are persisted (`src/core/openfactories.ts:83`,
   `src/core/openfactories.ts:289`, `src/core/openfactories.ts:326`). OF-18 evaluates closing
   steps from the plugin's own event log and OF-23 mines the in-memory trace, so a fresh
   process per event cannot serve them.
3. **Stateful injection.** `contextInjection` marks runs as injected, consumes `forceFull`,
   records `lastInjection` and persists (`src/core/openfactories.ts:631-663`). Calling it from
   a hook that fires more often than intended silently spends the OF-12 budget.

Conclusion: the mod is a thin, stateless client; a long-lived Node process owns the core.

## 5. Architecture

### 5.1 Process layout

```
Claude Code session
  |
  +-- hooks module (in-process, no Node APIs)
  |     register.js
  |       on('prompt.submit')      -> POST /event          { kind: "prompt" }
  |       on('tool.call')          -> POST /event          { kind: "tool", phase: "before" }
  |                                  await next(e)
  |                                -> POST /event          { kind: "tool", phase: "after" }
  |       on('prompt.section')     -> POST /inject         -> { text } | null
  |       on('turn.start')         -> POST /event          { kind: "turn", phase: "start" }
  |       on('turn.complete')      -> POST /turn-end       -> { reminder?: string }
  |       on('command.run')        -> POST /command        -> CommandResult
  |       on('tool.call') factory_*-> POST /tool/<name>    -> { result } | { deny }
  |
  +-- host process (Node, owns the core, one per project)
        src/adapters/host/daemon.ts
          http://127.0.0.1:<port>   Authorization: Bearer <token>
          Openfactories core + file-backed storage + gitStatus sampler
```

### 5.2 Transport

| Option | Mechanism | Status | Verdict |
| ------ | --------- | ------ | ------- |
| A | `$.process.open` persistent stdio channel with `send`, `read`, `end`, `close` | API exists (v2.1.336+); framing and back-pressure **Open** | P0 candidate. No port, no token file, no discovery. |
| B | `$.process.spawn` a daemon, then `$.http.fetch` to `http://127.0.0.1:<port>` | `spawn` and `http.fetch` are documented | Shipping default. Needs discovery and a token. |
| C | MCP stdio server declared in the plugin manifest, called from the mod with `$.mcp.call` | **Open**: can a mod call its own plugin's server, is it per session or shared, is it connected before the first hook | Rejected for the MVP. Useful in P3 only if we also want the tools over MCP. |

Option B details:

- The first hook of a session calls `$.process.spawn(['node', '<plugin>/host/daemon.js', '--port',
  '0', '--token', '<random>'])` and awaits the daemon's readiness line on stdout.
- The daemon writes a discovery file with `port`, `token`, `pid`, `project` and `startedAt` so a
  second Claude Code session in the same project reuses it instead of starting a second core.
- Location of the discovery file: `CLAUDE_PLUGIN_DATA` if the variable exists in a mod
  (**Open**), otherwise `<project>/.claude/openfactories/daemon.json`. The file is written with
  owner-only permissions.
- Idle shutdown after 30 minutes with no session, plus a drain on `session.end` when the last
  session ends. A stale discovery file is detected by `GET /health` and replaced.
- The daemon scrubs credential-shaped variables from its own environment at startup and passes
  an allowlist to any child process (the core's `safeEnvironment` in
  `src/core/shell/shell.ts:37` already does this for git).

### 5.3 Host API

All bodies are JSON, capped at 1 MiB, and every request carries `sessionID` and
`agentID?`. Every response is `{ ok: true, ... }` or `{ ok: false, error }`.

| Endpoint | Request | Response | Core call |
| -------- | ------- | -------- | --------- |
| `POST /event` | one `Observed` value | `{}` | `core.handle(event)` |
| `POST /inject` | `{ sessionID }` | `{ text, activeFactoryIDs }` or `null` | `core.contextInjection(sessionID)` |
| `POST /tool/factory_step` | `FactoryStepInput` | `{ content, isError }` | `core.factoryStep(input, sessionID)` |
| `POST /tool/factory_show` | `FactoryShowInput` | `{ content, isError }` | `core.factoryShow(input, sessionID)` |
| `POST /tool/factory_brief` | `FactoryShowInput` | `{ content, isError }` | `core.factoryBrief(input, sessionID)` |
| `POST /command` | `{ args }` | `CommandResult` | `core.command(args, sessionID)` |
| `POST /turn-end` | `{ reason }` | `{ reminder? }` | `core.turnEnd(sessionID)` |
| `POST /compaction` | `{}` | `{}` | `core.compaction(sessionID)` |
| `POST /forget` | `{}` | `{}` | `core.forgetSession(sessionID)` |
| `POST /pending-input` | `{ pending: boolean }` | `{}` | sets the host's pending-input flag |
| `GET /health` | none | `{ pid, version, sessions }` | none |

The adapter owns all harness calls; the core sees only `CoreHost` and `Observed` (OF-29).

## 6. `CoreHost` mapping

| `CoreHost` member | Implementation |
| ----------------- | -------------- |
| `project.canonical` | `fs.realpathSync(projectDirectory)` in the daemon; used as the trust key. |
| `project.directory` | The session's working directory, sent by the mod on first contact. |
| `home` | `os.homedir()`, so the global library stays `~/.config/openfactories/factories` (`src/core/openfactories.ts:139`). |
| `builtinFactoriesDir` | The shipped `factories/` directory inside the package. |
| `now()` | `Date.now()`. |
| `log()` | Daemon stderr plus an optional JSONL log under the plugin data directory when debug is on. |
| `storage` | File-backed JSON under `<project>/.claude/openfactories/`: `ledger/<sessionID>.json`, `trust.json`. `set` writes a temp file and renames. `scan({ prefix, limit, after })` lists keys in lexicographic order, which is what `/factory report` needs (OF-37). |
| `vcsStatus()` | The core's own `gitStatus(projectRoot)` in the daemon, sampled on tool and shell events. No mod call needed. |
| `isChildSession(id)` | `true` when the id contains `#agent:`. |
| `parentSessionID(id)` | The part before `#agent:`. |
| `hasPendingInput(id)` | The pending flag set by `tool.check` with an `ask` decision and cleared when the call resolves, plus any open `$.ui.ask`. **Open**: confirm the exact `tool.check` decision values in the type declarations. |
| `submitPrompt(id, text, delivery)` | `$.prompt.submit({ text })`. Claude Code has no steer, so both deliveries become "wait until idle". The daemon records the text so the next `prompt.submit` event can be classified as plugin origin. Reminder texts are retried from `turn.complete` if the call is refused. |
| `info(id, text)` | The mod returns `{ text, isTextDisplayOnly: true }` from `command.run` (v2.1.326+), or `$.ui.log` for a dim line Claude does not read. No turn is started. |
| `registryChanged()` | No-op in the MVP; used in P2 to regenerate skill files. |
| `form` | `$.ui.ask` driven one question at a time (section 10). |
| `debug` | `OPENFACTORIES_DEBUG` from `$.env.get`. |

## 7. `Observed` mapping

### 7.1 Event table

| `Observed` | Claude Code source | Fields |
| ---------- | ------------------ | ------ |
| `{ kind: "prompt", origin: "user" }` | `prompt.submit` | `text: e.text`. `messageID` left unset. |
| `{ kind: "prompt", origin: "plugin" }` | `prompt.submit` after `$.prompt.submit` | Classified by matching `e.text` against the texts the daemon submitted in this session. **Open**: check whether the event carries an origin field in the type declarations. |
| `{ kind: "tool", phase: "before" }` | `tool.call` before `next(e)` | `tool`, `callID` (the event's call id, **Open**), `paths`, `input`. |
| `{ kind: "tool", phase: "after" }` | The value `next(e)` resolves to | `status` from `isError`, `output` from `result`, `paths` as before. |
| `{ kind: "shell" }` | `tool.call` for a shell tool | `command` from `e.command` or `e.input.command`, `cwd` from the session working directory. |
| `{ kind: "result" }` | The resolved result of a shell tool | `exit` from the result payload, `output` from the result text. **Open**: the shape of a Bash result; fall back to `status` only. |
| `{ kind: "vcs" }` | Sampled by the daemon | `dirty`, `branch` from `gitStatus`. |
| `{ kind: "turn", phase: "start" }` | `turn.start` | `sessionID`. |
| `{ kind: "turn", phase: "end", outcome: "interrupted" }` | `turn.complete` with `e.isAborted` or `reason: "aborted"` | Mirrors `src/adapters/opencode-v2.ts:543-546`. `turnEnd()` is **not** called. |
| `{ kind: "factory" }` | Tool and command handlers | Emitted by the core's own handlers; the adapter does not synthesize it. |

### 7.2 Turn end

`turn.complete` for the main conversation (no `agentId`) is the only turn-end signal. The
adapter posts `/turn-end`; the daemon calls `core.turnEnd(sessionID)`
(`src/core/openfactories.ts:672`), which skips an interrupted turn, skips when
`hasPendingInput` is true, skips when no run is engaged, and otherwise returns a reminder at
most twice per run (OF-19). When a reminder is returned the mod calls `$.prompt.submit`.

Two safeguards, both required:

- Never submit when the core returned no reminder. A mod that submits at the end of every turn
  makes a `claude -p` run never exit.
- Do not await `$.prompt.submit` inside the `turn.complete` handler; schedule it and retry from
  the next `turn.complete` if it was refused.

### 7.3 Tool name mapping

| Claude tool | `Observed.tool` | `paths` | Notes |
| ----------- | --------------- | ------- | ----- |
| `Read`, `NotebookRead` | as is | `e.file_path` | |
| `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | as is | `e.file_path` | `MultiEdit` is one call with several edits in one file. |
| `Bash` | `bash` | none | Also emits `shell` and `result`. |
| `Glob`, `Grep` | as is | `e.file_path` when present | Read-only. |
| `Task`, `Agent` | `task` | none | The delegated work arrives as child events (section 11). |
| `WebFetch`, `WebSearch` | as is | none | |
| `mcp__*` | the full name | from the input when it has a path-like field | |
| `mcp__openfactories__factory_*` | not observed | none | The adapter's own tools are excluded from evidence so a step report does not count itself. |

Nested calls inside a Code Mode tool are **Open**: if the type declarations expose them, record
them with `metadata`; otherwise record the outer call only.

## 8. Context injection (OF-10 to OF-13)

### 8.1 Primary path

`on('prompt.section', ...)` asks the daemon for `core.contextInjection(sessionID)` and returns
`{ text }`, or nothing when the core returns `null`. The section is part of the system prompt,
so the text is present on every model request of the turn, which is what OF-10 asks for.

When the active set or a step changes, the shipped `prompt.section` hook returns
`{ text, breakPromptCache: true }` (v2.1.321 or later) without calling
`$.ui.invalidate('prompt.section')`; the only invalidations are `"tool.offer"` when the active
tool set changes. Without `breakPromptCache` Claude keeps reading the saved section text until a
new conversation or compaction. The shipped adapter also has opt-in `prompt.context` (fallback
section injection) and per-request `http.fetch` body rewriting alongside `prompt.compose`.

### 8.2 Budget semantics

`contextInjection` is stateful (section 4). On Claude Code it runs once per invalidation
instead of once per model request, so the OF-12 budget ("full body for the first three
injections, then a digest") is spent per invalidation rather than per request. Two consequences:

- Token cost per turn is lower than on OpenCode, because the block is not re-sent per request.
- A long turn does not degrade to digests on its own. To keep OF-12's intent, the adapter
  invalidates on turn start and on every step change, so a long turn still crosses the
  three-full-injection threshold.

### 8.3 Mid-turn step change

A section change reaches Claude on the **next turn**, not the next request. The `factory_step`
handler therefore appends the re-rendered block for that factory to its own tool result. The
model reads it on the next request of the same turn, with no cache break. This is the
mechanism that keeps OF-12's "full body on any step change" true inside a turn.

### 8.4 Compaction (OF-13)

- A classic `PreCompact` settings hook in `hooks/hooks.json` posts `/compaction`, which calls
  `core.compaction(sessionID)` and sets `compactionPending` in the ledger.
- After compaction Claude re-reads the section, so the hook runs again and
  `contextInjection` re-injects the full body of every active factory, which is OF-13.

### 8.5 Reinforcement and fallbacks

- `prompt.submit` may append a one-line reminder to `e.context` (read only by Claude) when a
  factory is active. It is cache-safe and cheap, and it covers the case where a section was
  not invalidated.
- `prompt.context` is the fallback if `prompt.section` turns out to be restricted to existing
  named sections (**Open**, section 20).
- `http.fetch` on engine-origin requests can rewrite `e.init.body` (v2.1.321+) and would give
  literal per-request injection. It is a P3 option only: it depends on the built-in guard not
  skipping the hook, and it is the most fragile surface in the host.

## 9. Model tools (OF-16)

Registration in a `session.start` hook:

```js
$.tool.register({
  name: "factory_step",
  description: "Record progress on an active factory step. ...",
  inputSchema: {
    type: "object",
    properties: {
      factory: { type: "string" },
      step: { type: "number" },
      status: { enum: ["done", "attested", "blocked"] },
      note: { type: "string" },
    },
    required: ["step", "status"],
  },
  isDeferred: false,
})
```

The model sees `mcp__openfactories__factory_step`. The schemas mirror `FactoryStepInput` and
`FactoryShowInput` (`src/core/openfactories.ts:67-76`). A `tool.call` hook filtered to the three
full names posts to `/tool/<name>` and returns `{ result }` or `{ deny }`.

Hiding the tools when no factory is active: shipped. A `tool.offer` hook returns
`{ isOffered: false }` (or `true` when a factory is active), and the adapter calls
`$.ui.invalidate('tool.offer')` with `breakPromptCache: true` when the offered state changes
(v2.1.331 or later).

Child sessions: `tool.call` fires for subagent calls with `e.agentId`. The handler refuses the
three factory tools in a subagent with a denial message; the adapter also routes child tool and
evidence events to the synthetic child session id for parent delegated evidence.

## 10. `/factory` command

`$.command.register({ name: "factory", description, argumentHint })` plus a `command.run` hook
that posts `/command` and maps `CommandResult`:

| `CommandResult` | Claude Code action |
| --------------- | ------------------ |
| `output` only | Return `{ text, isTextDisplayOnly: true }` for read-only output (`report`, `why`, `show`, `list`), so the user sees it and no turn starts. This is the `info()` path. |
| `prompt` | Return `{ text }` from `command.run` so Claude reads it, or call `$.prompt.submit({ text })`. The first is preferred: it needs no idle wait. |
| `form` | Run the interview with `$.ui.ask`, one question per call (OF-21). |
| `delivery: "steer"` | Mapped to a normal submission; there is no steer on Claude Code. |

The interview (OF-21) uses `$.ui.ask(question, labels)` for choice fields and a typed answer
otherwise, at most eight questions. If the user does not answer within ten minutes the adapter
falls back to the conversation, exactly as `src/adapters/opencode-v2.ts:296-311` does: submit
the prompt with the note that the questions must be asked in conversation.

`immediate: true` (run while Claude is working) is a P2 decision; the MVP registers a normal
command.

## 11. Child sessions (OF-14)

Claude Code subagents run inside the same session and are identified by `e.agentId` on
`tool.call`, `turn.*` and `prompt.*`.

- Child session id: `<sessionID>#agent:<agentId>`.
- `isChildSession` returns `true`; `parentSessionID` returns `<sessionID>`.
- The daemon mirrors child tool, shell and result events into the parent's evidence as
  delegated observations, which is what `factory_brief` needs.
- The child is never injected: the `prompt.section` hook returns nothing when `e.agentId` is
  set (**Open**: confirm that the section hook fires for subagent requests and carries
  `agentId`).
- Child prompts and turns never trigger or engage. `prompt.submit` for a child is dropped from
  the core's point of view by routing it to the child id.
- `agent.spawn` records the spawn, and `e.resume` is ignored so a resumed subagent is not
  counted twice.

## 12. Skills (OF-2, OF-28)

No dynamic skill registration is documented for mods, so the OpenCode behaviour of registering
every trusted factory as a host skill is not available as-is. Options:

| Option | Mechanism | Verdict |
| ------ | --------- | ------- |
| Static plugin skills | Ship `skills/<id>/SKILL.md` for the built-in factories | P2, cheap, covers only shipped factories. |
| Generated skills | On `registryChanged`, the daemon writes `<project>/.claude/skills/<id>/SKILL.md` for every trusted factory, skipping ids that already exist | P2, opt-in, because it writes into the user's project. |
| `skill.prompt` rewrite | Ship one `factory` skill and rewrite its text from the active factory | P3; the file is a valid skill for any harness (OF-28) but the rewriting is host-specific. |
| None | Injection plus `/factory` plus `factory_show` | MVP. This is the OF-30 degraded path, and it keeps the playbooks working. |

`setKnownSkillIDs` stays unset in the MVP, so the registry does not treat any id as taken.

## 13. Trust and storage (OF-25, OF-35, OF-15, OF-37)

- Storage root: `<project>/.claude/openfactories/`. Keys map to files: `trust` to `trust.json`,
  `ledger/<sessionID>` to `ledger/<sessionID>.json`. A session id containing `#agent:` is
  sanitised to a file-safe name.
- `scan({ prefix: "ledger/" })` returns keys in lexicographic order with an `after` cursor, so
  `/factory report` works across sessions and processes (OF-37).
- Trust is keyed by the canonical project path and stored in `trust`, never in a repo file
  (OF-35). Approval binds id plus content hash; editing a repo factory invalidates it.
- Claude Code's own project trust and plugin trust are separate concerns and do not grant
  factory trust.
- Writes are atomic (temp file plus rename) because several sessions may share one daemon.
- Retention: ledgers are kept until the user deletes them; `forgetSession` runs on an explicit
  session delete, which Claude Code does not expose, so the adapter offers
  `/factory forget <session>` in P2.

## 14. Security (OF-26, OF-27)

- A mod runs unsandboxed with the user's privileges. Keep the mod small and free of logic; all
  parsing of factory files stays in the core, which never executes a command taken from a
  factory file (OF-26).
- Factory bodies are third-party text. The core fences them (OF-27); the adapter must not
  unwrap or reformat the envelope.
- The loopback channel is a local capability:
  - bind `127.0.0.1` only, never `0.0.0.0`;
  - a random bearer token per daemon, passed as argv and stored in a discovery file with
    owner-only permissions;
  - reject any request without the token, cap bodies at 1 MiB, and validate every field against
    the `Observed` shape before it reaches the core;
  - no endpoint executes a command, opens a file from a request body, or returns file content
    from outside the storage root.
- The daemon inherits Claude Code's environment. It scrubs credential-shaped variables at
  startup and passes an allowlist to any child process.
- Enterprise caveat: where the built-in guard is loaded, `classic.*` hooks (including
  `PreCompact`) do not run for a user-installed mod. The adapter must degrade to
  `prompt.section` re-evaluation after compaction and log a warning, and the documentation must
  say that an administrator has to install the mod for full parity.

## 15. Windows

- `$.process.spawn` and `$.process.run` take an argv array with no shell, so there is no
  `cmd.exe` quoting problem. Start the daemon as `node <script>` rather than through an npm bin
  shim, because a `.cmd` shim reintroduces quoting.
- Loopback HTTP works on Windows without named pipes.
- Project paths are compared case-insensitively by the core (`src/core/paths.ts:29`).
- The discovery file path uses `path.join`; no drive-letter assumptions in the adapter.

## 16. Fidelity matrix

| Requirement | OF | Mechanism | Fidelity | Note |
| ----------- | -- | --------- | -------- | ---- |
| Prompt observation | OF-5, OF-39 | `prompt.submit` | Exact | Origin classification needs the submitted-text match. |
| Tool before and after | OF-6 | `tool.call` plus `next(e)` | Exact | |
| Shell command, cwd, exit code | OF-6 | `tool.call` for Bash | Approximated | Exit code shape is **Open**; fall back to `status`. |
| VCS dirty and branch | OF-6 | daemon `gitStatus` | Exact | |
| Injection as last system block on every model call | OF-10, OF-11 | `prompt.section` | Approximated | Present on every request, refreshed per invalidation. |
| Full body then digest budget | OF-12 | invalidation on turn start and step change | Approximated | Spent per invalidation, not per request. |
| Full body after compaction | OF-13 | `PreCompact` hook plus section re-read | Exact | Degraded under the enterprise guard. |
| Three model tools | OF-16 | `$.tool.register` | Exact | Hiding them is version-gated. |
| `/factory` command | OF-4, OF-20 | `$.command.register` | Exact | |
| Skills registered per factory | OF-2 | none in the MVP | Unavailable | OF-30 path; P2 options in section 12. |
| Turn start, turn end, idle | OF-17 | `turn.start`, `turn.complete` | Exact | |
| Interruption | OF-17 | `turn.complete` with `isAborted` | Exact | |
| Pending input | OF-17 | `tool.check` ask plus open `$.ui.ask` | Approximated | Decision values are **Open**. |
| Evidence from the plugin's own log | OF-18 | daemon event log | Exact | Requires the long-lived process. |
| One reminder, at most two | OF-19 | `turn.complete` plus `$.prompt.submit` | Exact | Never submit without a reminder. |
| Interview form | OF-21 | `$.ui.ask` sequence | Approximated | One question per dialog, plus the conversation fallback. |
| Trace from the plugin's log | OF-23, OF-24 | in-memory trace in the daemon | Exact | Dropped when the daemon exits. |
| Trust by layer, no self-approval | OF-25, OF-35 | `trust` key in project storage | Exact | |
| Fenced factory text | OF-27 | core | Exact | |
| Portable factory file | OF-28 | unchanged | Exact | |
| Core imports nothing from a harness | OF-29 | `src/core` untouched | Exact | |
| Degradation without hooks | OF-30 | commands and tools only | Exact | `disableAllHooks` and `--safe-mode` land here. |
| Cross-session report | OF-37 | storage `scan` over `ledger/` | Exact | |
| Child sessions not injected | OF-14 | synthetic child id | Exact | Mirroring depends on `agentId` being present on tool events. |

## 17. Packaging and install

Plugin directory (built from the repo, shipped inside the npm package):

```
openfactories/
  .claude-plugin/plugin.json
  hooks/hooks.json
  hooks/register.js            built from src/adapters/claude/register.ts
  hooks/register.test.ts       optional, for claude plugin test
  host/daemon.js               built from src/adapters/host/daemon.ts
  host/host-cli.js             one-shot CLI for classic settings hooks
  skills/                      optional static factory skills (P2)
  types/index.d.ts             required only when $.state or a namespace is used
```

`hooks/hooks.json`:

```json
{
  "modules": ["./register.js"],
  "hooks": {
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PLUGIN_ROOT}/host/host-cli.js\" compaction"
          }
        ]
      }
    ]
  }
}
```

The exact classic-hook schema in `hooks/hooks.json` and the plugin install commands
(`claude plugin` subcommands, local path versus marketplace) are **Open** and must be confirmed
against the manifest reference and the plugin CLI reference before release.

Distribution: publish the npm package with the plugin directory included, and add a marketplace
entry that points at it. For local development, install from a local path.

## 18. Tests

| Layer | What it covers | How |
| ----- | -------------- | --- |
| Core | Unchanged | Existing `tests/` with `tests/helpers.ts`. |
| Mod | Event to `Observed` mapping, tool schemas, command routing, child ids, injection invalidation, reminder submission | `tests/claude-adapter.test.ts` with a fake `$` and a fake host transport. No Claude Code process. |
| Host | Storage `scan` order, atomic writes, token auth, loopback-only bind, body cap, payload validation, session routing, idle shutdown | `tests/claude-host.test.ts` against the Claude host daemon on an ephemeral port (`tests/host.test.ts` covers the Codex daemon). |
| Mod in Claude Code | Hook registration, `claude plugin validate`, hook behaviour | `claude plugin test` with `*.test.ts` stubs, 5 s per test. |
| Replay | Factory fixtures | Existing `openfactories check` replay stays host-neutral; add a Claude-shaped stream only for adapter mapping tests. |
| Live smoke | One real session: `/factory <id>`, one step, one verified closing step | Manual, expensive, not in CI. Same shape as `tests/live/*.mjs`, which stay opt-in. |

## 19. Phased delivery

### P0: spikes (before any adapter code)

Each spike has a pass criterion and fits in a few hours.

1. `$.process.spawn` a Node daemon on Windows and read its readiness line.
2. `$.http.fetch` to `127.0.0.1` with a bearer header from inside a hook.
3. `$.process.open` framing, as the alternative to 1 and 2.
4. `prompt.section`: can a mod add its own section, where does it land in the system prompt,
   does the hook fire for subagent requests, does it carry `agentId`.
5. `breakPromptCache` and `$.ui.invalidate('prompt.section')` on a step change: does the text
   reach the next turn.
6. `tool.offer`: fields and effect, plus the version gate.
7. `tool.call` result shape for Bash: exit code, output, cwd.
8. `tool.check` decision values, for the pending-input flag.
9. `command.run` output modes in the terminal and in `claude -p`.
10. `$.prompt.submit` refusal cases and the retry path.
11. Does a mod resolve `node_modules` imports, and is `$.state` needed for module-level state.
12. Plugin install from a local path and `claude plugin validate`.

### P1: MVP

Daemon plus mod with: prompt, tool before and after, shell and result, vcs, turn start and end,
interruption, `/factory <id>` and read-only subcommands, the three tools, `prompt.section`
injection with invalidation, storage and trust, the stop check with reminders. No forms, no
skills, no report, no child mirroring beyond id routing.

### P2: parity

Interview through `$.ui.ask` with the conversation fallback, child evidence mirroring and
`factory_brief`, `/factory report` and `/factory why` as display-only output, generated skills,
`immediate` commands, `/factory forget`, idle shutdown tuning.

### P3: optional

Per-request injection through `http.fetch` body rewriting, tools also exposed over MCP, managed
or organisation-wide deployment notes.

### Core changes to consider separately

None are required for P1. Two are worth a review, each as its own change:

- A `CoreHost`-level clock or platform injection, so `process.platform` reads in
  `src/core/glob.ts`, `src/core/paths.ts` and `src/core/shell/shell.ts` become host-provided.
  This is the only blocker to running the core inside a mod in the future.
- An explicit `childSession` rejection in `factoryStep`, `factoryShow` and `factoryBrief`
  (section 9), if the core does not already refuse a child session.

Shipped beyond the original plan: `prompt.compose` section injection, `prompt.context` fallback,
per-request `http.fetch` body rewriting, and the `$.ui.ask` interview path are all present in
`src/adapters/claude/register.ts` (behind options where applicable). Tool hiding and the
synthetic child session id also shipped as planned above.

## 20. Open questions

| # | Question | How to verify |
| - | -------- | ------------- |
| 1 | Can a mod add its own system-prompt section, and where does it land? | Spike 4, plus the type declarations. |
| 2 | Does `prompt.section` fire for subagent requests, with `agentId`? | Spike 4. |
| 3 | Fields of `tool.offer` and `prompt.attachment`. | Search the type declarations copied into the mod directory by `claude plugin` tooling. |
| 4 | Bash result shape: exit code, output, cwd. | Spike 7. |
| 5 | `tool.check` decision values. | Spike 8. |
| 6 | Does `prompt.submit` carry an origin, or do we match submitted text? | Type declarations. |
| 7 | Is there a call id on `tool.call`? | Type declarations. |
| 8 | `$.process.open` framing. | Spike 3. |
| 9 | Does `CLAUDE_PLUGIN_DATA` exist for a mod? | Spike 1 and the env-vars reference. |
| 10 | Does a mod resolve npm imports? | Spike 11. |
| 11 | Can a mod call its own plugin's MCP server with `$.mcp.call`? | Spike, only if P3 is pursued. |
| 12 | Does the core refuse tools for a child session? | Read `factoryStep` in `src/core/openfactories.ts`. |
| 13 | What happens to a live run when the daemon restarts? | Read the ledger load path; `lastInterrupted` exists in the ledger shape, confirm who sets it. |
| 14 | Classic hook schema inside `hooks/hooks.json`, and plugin install commands. | Manifest reference and plugin CLI reference. |

## 21. Sources

Read directly on 2026-12-13:

- `https://code.claude.com/docs/en/plugins/mods/overview.md`
- `https://code.claude.com/docs/en/plugins/mods/api.md`
- `https://code.claude.com/docs/en/plugins/mods/events.md`
- `https://code.claude.com/docs/en/plugins/mods/reference.md`

Referenced for follow-up, not read here:

- `https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts`
- `https://code.claude.com/docs/en/plugins/manifest-reference.md`
- `https://code.claude.com/docs/en/plugins/cli-reference.md`
- `https://code.claude.com/docs/en/hooks.md`
- `https://code.claude.com/docs/en/env-vars.md`
- `https://code.claude.com/docs/en/settings-reference.md`
