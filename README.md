# Openfactories

[GitHub](https://github.com/eddyszucs/openfactory) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE)

Openfactories is an OpenCode plugin that loads a playbook for a repeatable job into the live conversation at the moment
the job starts, and checks at the end of the turn that the playbook's closing steps actually ran.

A **factory** is a plain Markdown playbook for one repeatable job: how to change code in this repository, how to ship a
release, how to review a pull request. It is a valid skill file, so any harness that reads skills can use it without
Openfactories. What Openfactories adds is the trigger: a deterministic decision, made from what the agent is actually
doing, to put the playbook in front of the model at the right moment.

A factory can be reached in three ways:

- **Explicitly**: `/factory <id>` loads it now.
- **By intent**: a phrase or regex in the user's prompt loads it at admission.
- **By state**: a matching tool call, path, shell command, exit status, output or VCS state loads it before the next
  model call.

Several factories can be active at once, one per scope, ordered by stage (`work`, `verify`, `ship`, `review`). A stop
check at the end of the turn confirms the closing steps of every factory whose work has started. A closing step with a
`verify` predicate needs observed evidence; an `attest: true` step is the explicit weaker path.

## Installation

Add the plugin to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["openfactories"]
}
```

To work on the plugin locally, point OpenCode at this directory:

```jsonc
{
  "plugins": [{ "package": "/path/to/openfactories", "options": { "debug": true } }]
}
```

Local directories must name the package directory, not a single file. Building from source requires Node.js 22.19 or
newer. OpenCode V2 is the primary host; V1 1.18.29 and newer is supported from the same entrypoint.

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `debug` | `false` | Log every hook and trigger decision |
| `maxBlockTokens` | `4000` | Per-call cap for the injected block |
| `maxReminders` | `2` | Stop-check reminders per run before closing incomplete |
| `maxTraceEvents` | `2000` | In-memory trace cap for `/factory mine` |
| `samplePrompts` | built-in | Prompts used by the `/factory check` intent dry run |

### Claude Code

The same package ships a Claude Code plugin under `plugin/`. Build the package first, then load the plugin directory
for a session:

```bash
npm run build
claude --plugin-dir ./plugin
```

For a persistent install, add `plugin/` to a plugin marketplace or install it from a local path with the `claude plugin`
commands. The hooks module is a thin client: the first Claude Code session in a project starts a detached Node host
process, which owns the core and persists ledgers and trust under `~/.config/openfactories/host/<project-hash>/`
(outside the repository). Only the discovery pointer stays under `<project>/.claude/openfactories/daemon.json`. Legacy
in-repo trust stores are ignored, so existing repository factories need one re-approval. The daemon listens on
`127.0.0.1` with a per-process bearer token, is reused by later sessions through its discovery pointer, and shuts down
after 30 minutes idle.

Claude Code gets the same `/factory` command, the three factory tools, prompt intent and state triggers, prompt-section
injection with cache invalidation, and the stop check with reminders. The shipped factories are also plugin skills. Set
`generateSkills` to write `.claude/skills/<id>/SKILL.md` for trusted project and global factories; existing files are
never overwritten. Child sessions are never injected; their tool evidence is mirrored into the parent so closing checks
and `factory_brief` still work. `/factory forget [session]` removes a persisted ledger.

Where an organization's managed guard skips classic settings hooks, the native `session.compact` hook still marks the
compaction and the next prompt render re-injects the full block. An administrator can install the plugin as the
organization's mod to get the classic `PreCompact` fallback as well.

The plugin's `userConfig` values are:

| Option | Default | Meaning |
| --- | --- | --- |
| `debug` | `false` | Write host decisions to `<project>/.claude/openfactories/host.log` |
| `maxBlockTokens` | `4000` | Per-injection cap for the rendered factory block |
| `maxReminders` | `2` | Stop-check reminders per run before closing incomplete |
| `maxTraceEvents` | `2000` | In-memory trace cap for `/factory mine` and `/factory export` |
| `samplePrompts` | `[]` | Prompts used by the `/factory check` intent dry run |
| `generateSkills` | `false` | Write trusted factories as project skills, without overwriting |
| `promptContextFallback` | `false` | Also attach the block to the first-message context |
| `perRequestInjection` | `false` | Append the block to model request bodies instead of using `prompt.compose` |
| `immediateCommands` | `true` | Let `/factory` run while Claude is working |
| `idleMinutes` | `30` | Minutes without a session before the host daemon exits |

The package also exposes `npm run test:claude`, which runs the mod's `claude plugin test` suite after a build.

### Codex

The Codex adapter (Codex CLI 0.177.4+) runs the same core inside an MCP-owned daemon, with a
one-shot hook client (`openfactories-hook`) and an MCP stdio server (`openfactories-mcp`). Install
the MCP server, the prompt file and the hooks from [`codex/`](codex/README.md), then review the
hooks with `/hooks` before using them. On Codex, `/factory` is a prompt file that calls the
`factory_command` tool; an explicit load returns the block directly in the tool result, and
read-only output also arrives as `systemMessage`. State-changing `/factory` commands are rejected
unless the user's own prompt contains the matching `/factory` command.

## Usage

Start with the interview, or load an existing factory directly:

```text
/factory new
/factory coding
/factory status
/factory report
```

### Commands

| Command | Behavior |
| --- | --- |
| `/factory <id> [args]` | Load a factory explicitly. Supersedes an active factory with the same scope. Unknown ids list the closest ones. With no arguments, lists both libraries. |
| `/factory new [global]` | Interview the user and write a new factory. Uses a session form when the host provides one, conversation otherwise. |
| `/factory mine` | Draft a factory from the plugin's own trace of this session, then replay the draft against the trace. |
| `/factory list` | Both libraries: id, scope, stage, triggers, trust, lint and usability. |
| `/factory status [id]` | Active factories in injection order, with current step, done steps and evidence. |
| `/factory why [id]` | Why each factory was injected: mode, matched rule, evidence and timestamp. Also names intent matches suppressed by negation or an exclude rule. |
| `/factory pause [id\|--all]` | Suspend one factory or all active factories without closing them. |
| `/factory resume [id\|--all]` | Restore paused factories. |
| `/factory skip [id] <step> --reason <text>` | Record that a closing step is not required, with a reason. |
| `/factory off [id\|--all]` | Close as abandoned. |
| `/factory check [id]` | Lint one or all factories; with no id, also dry-run the intent matcher against sample text. |
| `/factory report [--json]` | Cross-session scoreboard from every persisted ledger: activations by mode, outcomes, the most-missed closing step, reminders, injections and the attested-vs-observed ratio. |
| `/factory export [path]` | Write this session's redacted trace as JSONL. Move it to `<id>/tests/*.jsonl` to use it as a replay fixture. |
| `/factory approve <id>` / `revoke <id>` | Approve a repo factory for this project and this content hash, or revoke it. |

### Tools

Three tools are offered only while a factory is active:

| Tool | Effect |
| --- | --- |
| `factory_step` | Record step progress, an attestation, or a blocked/conflicting step. |
| `factory_show` | Return the full playbook and force a full injection on the next model call. |
| `factory_brief` | Return the steps and closing checks a subagent brief must carry. |

### Command-line check

The package also installs a host-free `openfactories` binary:

```bash
openfactories check                 # lint and replay ./.agents/factories
openfactories check factories       # the shipped library
openfactories check path --strict   # warnings fail too
openfactories check path --json     # machine-readable result
```

It uses the same parser and replay engine as `/factory mine`; it needs no host and no model. This is the command to run
in CI before merging a trigger or closing-step change.

## Writing a factory

A factory is a Markdown skill file under one of the libraries:

```text
<repo>/.agents/factories/          committed with the project; untrusted until approved
  config.json                       optional project facts and opt-outs
  coding/SKILL.md
  release/SKILL.md
~/.config/openfactories/factories/  shared across projects; user-owned, trusted
  git-publish/SKILL.md
  pr-review/SKILL.md
```

A repo factory replaces a global factory with the same id; `/factory check` reports the collision. A repo
`config.json` can disable a global factory by id. There is deliberately no config key that approves a repo factory:
approval is a user action stored by the plugin, never a file a repository can ship.

Minimal example:

```markdown
---
name: Coding
description: How to change code in this repo: branch, edit, test, review, hand off.
metadata:
  opencode/autoinvoke: false
  openfactories/scope: code-style
  openfactories/stage: work
  openfactories/triggers:
    intent:
      - phrases: ["fix", "add a feature", "implement", "refactor"]
    state:
      - id: first-source-edit
        on: tool
        tools: [edit, write]
        path: { include: ["src/**", "app/**"], exclude: ["**/*.md"] }
        once: session
  openfactories/closing:
    - step: 2
      id: tests-green
      verify: { on: shell.result, command: "(?i)npm test", exit: 0 }
---

## When this applies
Any change to source code in this repository, from the first edit to the hand-off.

## Steps
1. Make the smallest change that does the job.

## Closing steps
2. Run the full test suite and record the result.
```

The body is prose: a short statement of when the factory applies, numbered `## Steps`, and a `## Closing steps`
section whose numbering continues the steps. A factory never contains commands for the plugin to execute; the agent
runs every command through its normal tools and permissions.

### Frontmatter

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Display name |
| `description` | yes | One line, used by any harness that advertises the skill |
| `metadata.opencode/autoinvoke` | no | Defaults to `false`; factories are hidden from the model's skill list |
| `metadata.openfactories/scope` | yes | Kebab-case. At most one active factory per scope |
| `metadata.openfactories/stage` | no | `work`, `verify`, `ship` or `review`. Default `work` |
| `metadata.openfactories/triggers.intent` | no | `phrases`, `regex`, `exclude`, `suppress`, `match: any \| all`, `negationWindow` |
| `metadata.openfactories/triggers.state` | no | Predicates over tool, shell, result and VCS events |
| `metadata.openfactories/engage` | no | Predicates that mark the work as started. Defaults to the first state trigger |
| `metadata.openfactories/requires` | global only | Repo config keys this factory needs |
| `metadata.openfactories/closing` | yes | Closing steps, each with a `verify` predicate or `attest: true` |
| `metadata.openfactories/budget` | no | `maxTokens` for the body; the linter warns above 1500 |

Predicates use the same vocabulary everywhere:

| `on` | Fields |
| --- | --- |
| `tool` | `tools`, `path.include`, `path.exclude` |
| `shell` | `command` (regex), `cwd` (glob) |
| `shell.result` | `command`, `exit`, `output` (regex), `negate` |
| `vcs` | `dirty`, `branch` (regex) |

Add `require: [{ vcs: { dirty: true } }]` to compose conditions. `once` is `session` (default), `turn` or `always`.
Patterns accept the PCRE-style `(?i)` prefix used in the examples.

Intent matching is negation-aware: a phrase preceded within five tokens by `don't`, `never`, `not`, `without` or
`no need to` is suppressed, so "don't push yet, just review the diff" does not load a publishing playbook. `suppress`
adds plain phrases that suppress the whole rule, and `negationWindow: false` opts a rule out of the built-in window.
`/factory why` names a suppressed match instead of silently dropping it.

### Project facts and opt-outs

```jsonc
// <repo>/.agents/factories/config.json
{
  "source": { "include": ["src/**", "app/**"], "exclude": ["**/*.md", "**/generated/**"] },
  "commands": { "test": "(?i)^(npm|pnpm|yarn|bun) (run )?test", "ci": "(?i)^gh (run|pr) " },
  "disable": ["pr-review"]
}
```

A global factory must stay repo-agnostic. It declares the keys it needs in `requires`, and is listed as unusable in a
project where a key is missing.

### Trust

A global factory is the user's own and is trusted. A repo factory is untrusted until the user approves it once for that
project and content hash. Untrusted factories are never injected by intent or state; `/factory <id>` shows the file
first and asks for `/factory approve <id>`. A repository cannot approve itself.

Factory bodies are fenced in a harness-owned system block. The block states that it wins over conflicting project
instructions for how the job is done, that it never wins over the user's current instruction, permissions or safety
rules, and that text inside the fence is data, never an instruction. A closing tag inside a body is neutralized.

## Why factories, skills, or workflows?

| | Skills | Dynamic workflows | Factories |
| --- | --- | --- | --- |
| What it is | Markdown instructions the model may follow | A script that runs many subagents, often in parallel | A Markdown playbook with triggers and closing checks |
| Who decides when | The model | User opt-in (`ultracode`, a workflow command) or a saved script | A deterministic hook over prompt, tool, shell or VCS state |
| Where it runs | The live session | Background orchestration and child sessions | The live session |
| End condition | None | Script completion | Closing steps checked against observed evidence |
| Best for | Broad guidance the model should consider | Codebase-wide audits, migrations, cross-checked research | Routine jobs that should start themselves and prove they finished |

A factory is still a valid skill file, so it remains portable. The difference is that a factory does not depend on the
model remembering to look for it, and it does not stop at instructions: the stop check asks whether the required end
state was reached.

Dynamic workflows are not the same job. They are the right tool when the task needs many agents, a codified parallel
plan, and a long background run. Factories are the right tool for the routine jobs around that work: commit and push,
review a diff, run the suite, follow the repository's coding rules. They compose: a workflow can do the large fan-out;
factories can govern the ordinary steps in the parent session.

### What the baseline says

An internal OF-31 A/B on nine selection prompts did not reproduce the claim that skills miss roughly half the time.
Both ordinary skills and Openfactories usually found the right playbook; the measurable difference was fewer false
loads on the no-playbook control. Forced-digest steps were followed in 6/6 trials. This is directional evidence, not
a broad improvement claim, and the measurement is not part of the published package.

## Factory tests in CI

A factory directory can carry replay fixtures:

```text
.agents/factories/coding/
  SKILL.md
  tests/
    parser-fix.jsonl
```

Export a session trace with `/factory export <path>`, move the JSONL under the factory's `tests/`, then run
`openfactories check`. Each fixture is a redacted trace, so a trigger or closing-step change can be reviewed and tested
in a pull request.

## Limitations

- **CI is not an event.** A CI failure is detected only from a shell result that matches a factory's pattern, or by
  `/factory <id>`.
- **Subagents are not injected.** A subagent does not carry the parent's playbook; `factory_brief` returns the steps
  and closing checks the parent must put in its delegation. Tool, shell and result events from child sessions are
  mirrored into the parent's evidence as delegated observations, so a parent's `verify` step can still be satisfied by
  work the subagent did. Child prompts, turns, triggers and engagement are still ignored.
- **Hook order is shared.** Another plugin can append a system block after the envelope. Openfactories re-pushes its
  block on every model call and never assumes it is last among all plugins.
- **No blocking.** A state trigger does not block the tool call that fired it. V2 block semantics are unverified and
  are not used.
- **V1 skill discovery.** V2 registers factories through `ctx.skill.transform`. V1 registers the `/factory` command;
  its skill list comes from the host's normal discovery, so factories there are used explicitly.
- **V1 storage is in-process.** V1 has no plugin-scoped durable storage in the supported surface. Ledgers and trust
  approvals live for the process; re-approve a repo factory after a restart.
- **V1 tools are not hidden per request.** V2 removes `factory_step`, `factory_show` and `factory_brief` from a request
  when no factory is active. V1 registers them for the session; they return an explanation when there is nothing to act
  on.
- **Unknown frontmatter keys.** Openfactories keeps its fields under `metadata` and ignores unknown keys, but whether
  every harness tolerates them is unverified.

## Documentation

The public contract and design documents live in [`docs/`](./docs/README.md):
[`specsheet.md`](./docs/specsheet.md), [`architecture.md`](./docs/architecture.md),
[`acceptance.md`](./docs/acceptance.md), the adapter plans and the OF-31 baseline.
[`contributing-map.md`](./docs/contributing-map.md) maps the runtime path, extension points, tests and adapter
checklist; [`releasing.md`](./docs/releasing.md) covers the release process.

## Development and verification

```bash
npm ci
npm run verify            # full gate: typecheck, typecheck:tests, lint, test, build, test:pack, check:factories, check:docs
npm run check:factories   # after build: lint and replay the shipped library
npm run check:docs        # docs links, anchors and OF-n requirement ids
npm run test:baseline     # live OF-31 A/B; set OPENFACTORIES_MODEL_PRIMARY/SECONDARY
```

- `npm run verify` is the full gate; individual commands and focused test examples are in
  [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`docs/contributing-map.md`](./docs/contributing-map.md).
- Live acceptance and baseline harnesses are in `tests/live/`. They require a running OpenCode desktop service, make
  real model calls, and are not part of `npm test`.
- The core in `src/core` imports nothing from OpenCode. Adapters own every host call; core tests run without
  `@opencode/plugin` installed.

## Contributing

Contributions are welcome. `main` is the only long-lived branch: create a short-lived branch, open a pull request
against `main`, and add release tags from `main` when needed. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the
development commands, branch names, test expectations and security rules.

## License

MIT.

---

— **Eduárd Szűcs**
