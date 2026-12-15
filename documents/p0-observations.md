# P0 observations

Status: 2026-12-11. These findings come from the installed `@opencode/plugin` 2.5.1 and `@opencode-ai/plugin` 1.19.6
type definitions, the published API schema at `https://opencode.ai/docs/openapi.json`, and the docs read on
2026-12-11. They are static findings. A live-host run is still the final check before publishing behaviour claims.

## Turn end

- V2 exposes `ctx.session.hook("experimental.idle", ({ sessionID, background }) => …)`. It runs when the root session
  finishes model work and has no pending input, just before it goes idle. It does not run after interruption, failure,
  or control-only work such as a manual compaction. This is the stop-check signal.
- The V2 event union also contains `session.idle`, `session.execution.started`, `session.execution.succeeded`,
  `session.execution.failed` and `session.execution.interrupted`. `session.idle` is kept as a fallback. The core
  collapses duplicate turn-end signals inside a short window and lets a later idle after background work through.
- `session.execution.started` increments the turn counter for `once: turn`.
- `session.compaction.ended` resets the digest window (OF-13).
- V1 uses the `event` hook and `session.idle`, with `properties.sessionID`.

## Tool blocking

`ctx.tool.hook("execute.before")` gives a mutable `input`, but the docs do not define a rejection or block contract for
V2. Version 1 observes the call and injects before the next model call; it does not block (D-9).

## Shell commands

`ctx.shell.hook("create.before")` exposes `command`, `cwd`, `timeout`, `shell` and `env`, but no session id and no call
id. Openfactories therefore observes shell commands through the shell tool's `tool.execute.before` / `execute.after`
hooks, which do carry `sessionID`, `id` and `input.command`. This keeps shell events attributable to a session and lets
the result event carry an exit status. The shell create hook remains unused in version 1.

## Frontmatter

The skills docs define `metadata.opencode/autoinvoke` and `disable-model-invocation`. Whether a strict harness rejects
unknown keys under `metadata` remains **unverified** (OF-28). Openfactories keeps every field under `metadata` to
minimize that risk and treats unknown metadata keys as warnings.

## Forms

- V2 has `ctx.session.form.create`, `get`, `list`, `reply`, `cancel`.
- The event union contains `form.created`, `form.replied` and `form.cancelled`. `form.replied` carries
  `{ id, sessionID, answer }`, which is enough to continue the interview without polling.
- `/factory new` creates an eight-field form and falls back to conversation if form creation fails or the form is not
  answered within ten minutes.

## Session roots

- `Session.Info.parentID` identifies a child session. V2 reads it through `ctx.session.get`; V1 does the same through
  `client.session.get`.
- `experimental.idle` is delivered for the session that went idle. Child sessions are ignored by the core.

## V2 request and tool shapes

- `ctx.session.hook("context")` exposes `system: SystemPart[]`, `tools: Record<string, { description, input }>` and
  `options`. Pushing `{ type: "text", text }` makes the block the last system part.
- `ctx.tool.transform` takes a synchronous editor with `add`, `update`, `remove`; tool inputs are JSON Schema and
  results use `{ content, metadata }`.
- `ctx.skill.transform` takes `{ id, name, description, path, content, autoinvoke }`.
- `ctx.command.transform` takes `{ name, description, execute({ sessionID, prompt, delivery }) }`.
- `ctx.storage` is plugin-scoped and JSON-valued, with `get`, `set`, `remove`, `scan`.
- `ctx.vcs.get()` and `ctx.vcs.status()` return `{ location, data }` wrappers. `data` is `Vcs.Info` / `Vcs.FileStatus[]`.

## V1 mapping used

| Concern | V1 hook |
| --- | --- |
| Prompt admission | `chat.message` |
| Inject into request | `experimental.chat.system.transform` |
| Observe tools | `tool.execute.before` / `tool.execute.after` |
| Turn end | `event` + `session.idle` |
| Command | `config.command.factory` + `command.execute.before` |
| Tools | `tool` map from `@opencode-ai/plugin` |
| Storage | memory for the plugin process; trust is re-requested after a restart |

V1 has no plugin-scoped storage and no `ctx.skill.transform`. The command is registered; skills come from the host's
normal discovery. This is the documented V1 degradation.

## Still to measure live

- The exact `experimental.idle` behaviour across OpenCode releases (R-1). The package pins `@opencode/plugin` 2.5.1.
- Whether a project instruction can still outweigh the envelope on a given model, per model (A-1 / A-2).
- Form reply delivery and timeout behaviour in the desktop and TUI clients.
- Whether a harness rejects unknown frontmatter keys (OF-28).

## Live run findings, 2026-12-11

A live run against the OpenCode 2.5.1 desktop service in isolated temporary projects confirmed the turn-end signal:
reminders and complete reports were produced at idle. It also found four concrete host behaviours that changed the
implementation:

1. **Code Mode hides nested tools.** When the model writes a file in Code Mode, the tool hook reports one `execute`
   call whose `input.code` contains `tools.write(...)`, not a separate `write` hook. State triggers must normalize
   nested `write`, `edit`, `patch`, `read`, `bash` and `shell` calls from that code. A-3 exercises this path.
2. **Informational synthetic messages resume the model by default.** `ctx.session.synthetic` without `resume: false`
   wakes the agent; `/factory list` then caused the model to act on the listing. Command output uses
   `resume: false`, so it lands in the session inbox without a turn.
3. **Tool paths arrive absolute.** The core normalizes `event.paths` to repo-relative before glob matching; without
   this, `src/**` never matched a Windows absolute write path.
4. **Digests must truncate step text.** A digest that embeds the full next-step text can exceed the whole-block cap.
   Digest step text is now one line.

The full results are in [`live-acceptance.md`](live-acceptance.md) and
[`live-acceptance-results.json`](live-acceptance-results.json).
