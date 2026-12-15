# Openfactories: spec sheet

Status: implemented, 2026-12-15 (draft 2 was 2026-12-11). OpenCode V2/V1, Claude Code and Codex adapters, the
host-free check CLI and the Codex MCP server ship. Requirements OF-1...OF-39 are implemented and tested except the
deliberately live-only OF-31 baseline; acceptance status lives in `documents/acceptance.md`. The companion file
`documents/architecture.md` says how it is put together.

Changes in draft 2: D-1 to D-4 are resolved (section 10). The library is now two layers, repo and global. Several
factories may be active at once, ordered by stage and limited to one per scope, which changed the ledger, the injection
block, the token budget and the stop check. A repo config can no longer pre-approve its own factories.

Every API fact in this document was read from the OpenCode docs on 2026-12-11 (sources in section 12). Facts that are not
verified are marked **unverified** and appear as risks or open decisions, never as requirements.

## 1. What it is

Openfactories loads a playbook for a repeatable job into the live conversation at the moment the job starts, and checks
at the end of the turn that the playbook's closing steps actually ran.

A **factory** is a plain Markdown playbook for one repeatable job: how to change code in this repo, how to ship a
release, how to review a pull request. It is a valid skill file, so any harness that reads skills can use it without
Openfactories. What Openfactories adds is the trigger: a deterministic decision, made from what the agent is actually
doing, to put the playbook in front of the model at the right moment.

Three ways to reach a factory:

| Mode | Trigger | Decided by |
| --- | --- | --- |
| Explicit | The user types `/factory <id>` | The user |
| By intent | The prompt implies the job | A matcher over the prompt text |
| By state | The agent's own actions give the job away | Predicates over observed tool, shell and VCS events |

Injection happens in the live conversation, never in a subagent, so the agent keeps its context and starts following
the steps. More than one factory can be active in a session: coding standards and publishing to git are separate jobs
that often happen in one sitting, and both have to be present (D-4). A stop check at the end of the turn confirms the
closing steps of each factory whose work has actually started.

## 2. Why the trigger is the product

Skills already let a model pick a playbook from its description. It misses often, and it misses most on the jobs that
matter: git, shell and editing code are things the model believes it already knows. Hooks are reliable but dumb: they
fire on names, not on meaning. Openfactories combines the two. The playbook stays a portable skill file, the trigger is
a deterministic hook that watches what the agent does, and loading no longer depends on the model remembering to ask.

The pitch claimed that "skills miss roughly half the time". That was a claim, not a measurement. OF-31 now has a
recorded A/B baseline in [`baseline.md`](baseline.md), including a no-playbook control and a negation trap. On the
selection prompts it did not reproduce the half-miss claim: both arms usually found the right playbook, and the measured
benefit was fewer false loads on one model. The numbers there — not the pitch — are what the project may claim.

## 3. Glossary

| Term | Meaning |
| --- | --- |
| Factory | One playbook file, `<id>/SKILL.md`, with trigger and closing metadata in its frontmatter |
| Trigger | A rule that decides a factory applies now: explicit, intent or state |
| Evidence | The concrete observation that fired a trigger: the matched pattern, the tool call id, the path or command |
| Injection | Adding the active factories to the model request as a system block, for one model call |
| Scope | What a factory governs, such as `code-style` or `vcs-publish`. At most one active factory per scope |
| Stage | Where a factory sits in the order of work: `work`, `verify`, `ship`, `review`. Decides injection order |
| Engaged | A factory whose work has started. Only engaged factories are checked at turn end |
| Ledger | The per-session record of every active factory, its steps, evidence, reminders and outcome |
| Closing step | A step the playbook requires before the job may be called finished |
| Attestation | The agent's own statement that a step is done, used where no machine check exists |
| Superseded | A run closed because the user explicitly loaded another factory with the same scope |
| Metafactory | The factory that writes factories: the interview behind `/factory new` and the mining behind `/factory mine` |
| Trace | The plugin's own ordered log of what happened in a session, used by `/factory mine` |
| Repo library | Factories committed with the project, in `<repo>/.agents/factories/` |
| Global library | Factories shared across projects, in `~/.config/openfactories/factories/` |

## 4. Scope of version 1

In scope:

- opencode V2 as the primary host, with an opencode V1 fallback from the same package entrypoint.
- A harness-neutral core (factory parsing, trigger matching, ledger, evidence, injection text) with thin adapters.
- The three trigger modes, several active factories with scope and order, the ledger, the stop check, `/factory`
  commands, the Metafactory, lint.
- Two libraries: repo and global, with repo precedence and a per-project opt-out for global factories.
- A trust gate for factories that arrive inside a repository.

Out of scope for version 1:

- Running a factory in a subagent. Injection is in the live conversation by design.
- Blocking a tool call until the playbook has been read. V2 block semantics are **unverified** (D-9).
- Remote or HTTP factory catalogs, and any network fetch of factory content.
- Watching CI. opencode has no CI event; see OF-6a for what version 1 does instead.
- Cross-session orchestration, scheduling, or writing files from the plugin itself.
- An MCP server. State lives in the plugin.
- Semantic conflict detection between two factories. Conflicts are prevented structurally by scope and reported by the
  agent when it notices one (OF-11).

## 5. Commands

All commands are registered by the plugin and run in the current session. Where a command takes an optional id and
exactly one factory is active, the id may be omitted.

| Command | Behavior |
| --- | --- |
| `/factory <id> [args]` | Load a factory explicitly. It supersedes an active factory with the same scope. Unknown id lists the closest ids. No id lists all. |
| `/factory new [global]` | Interview the user and write a new factory into the repo library, or the global library with `global`. |
| `/factory mine` | Propose a factory from what just happened in this session. |
| `/factory list` | Show both libraries: id, scope, stage, trigger modes, trust state, lint status, usability here. |
| `/factory status [<id>]` | Show the active factories in injection order, with current step, done steps and evidence. |
| `/factory why [<id>]` | Explain why each active factory was injected: mode, matched rule, evidence, timestamp. |
| `/factory pause [<id>\|--all]` / `/factory resume [<id>\|--all]` | Suspend and restore without closing. |
| `/factory skip [<id>] <step> --reason <text>` | Record a user decision that a closing step is not required, with the reason. |
| `/factory off [<id>\|--all]` | Close as abandoned. |
| `/factory check [id]` | Lint one or all factories; with no id, also dry-run the intent matcher against sample text. |
| `/factory report [--json]` | Cross-session scoreboard over every persisted ledger: activations by mode, outcomes, most-missed closing step, reminders, injections and the attested-vs-observed ratio. |
| `/factory export [path]` | Write the current session's redacted trace as JSONL, for a `<id>/tests/*.jsonl` replay fixture. |

`/factory why` is not decoration. Deterministic injection that cannot explain itself is indistinguishable from a bug,
and it is the first thing anyone will ask when the wrong playbook appears.

The package also installs a host-free `openfactories check [library-dir]` command. It lints the library and replays
each `<id>/tests/*.jsonl` fixture with the same parser and replay engine as `/factory mine`, so a factory can be tested
in CI before a trigger or closing-step change is merged.

## 6. The factory file

Two libraries:

```text
<repo>/.agents/factories/          committed with the project; untrusted until approved
  config.json                       optional project facts and opt-outs
  coding/SKILL.md
  release/SKILL.md
~/.config/openfactories/factories/  shared across projects; user-owned, trusted
  git-publish/SKILL.md
  pr-review/SKILL.md
```

Precedence: a repo factory replaces a global factory with the same id, and the collision is reported by `/factory
check`. A repo `config.json` may disable a global factory by id. The repo path follows the `.agents/skills` convention
opencode already reads (D-2); the global path is D-13.

Frontmatter. Everything Openfactories adds sits under `metadata` with an `openfactories/` prefix, mirroring opencode's
own `metadata.opencode/autoinvoke` convention, so a harness that validates frontmatter strictly has the least reason to
reject the file. Tolerance of unknown keys is **unverified** (OF-28).

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Display name |
| `description` | yes | One line, used by any harness that advertises the skill |
| `metadata.opencode/autoinvoke` | no | Defaults to `false` for factories: hidden from the model's skill list, still loadable by id |
| `metadata.openfactories/scope` | yes | Kebab-case. What this factory governs. One active factory per scope |
| `metadata.openfactories/stage` | no | `work`, `verify`, `ship` or `review`. Default `work`. Decides injection order |
| `metadata.openfactories/triggers.intent` | no | Phrase sets and regular expressions matched against the prompt text; `suppress`, `exclude` and the built-in negation window keep negated requests from firing a playbook |
| `metadata.openfactories/triggers.state` | no | Predicates over observed events |
| `metadata.openfactories/engage` | no | Predicates that mark the factory's work as started. Defaults to its first state trigger |
| `metadata.openfactories/requires` | global only | Repo config keys this factory needs, for example `["source", "commands.test"]` |
| `metadata.openfactories/closing` | yes | Closing steps, each with a `verify` predicate or `attest: true` |
| `metadata.openfactories/budget` | no | `maxTokens` for the body; the linter warns above 1500 |

Body contract: a short statement of when the factory applies, numbered `## Steps`, and a `## Closing steps` section
whose numbering continues the steps. Prose only. A factory never contains commands for the plugin to execute; the
agent runs every command through its normal tools and permissions.

Intent matching is negation-aware. A phrase or regex match preceded within five tokens by `don't`, `never`, `not`,
`without` or `no need to` is suppressed; a clause boundary ends the window. `suppress` adds plain phrases that suppress
the whole rule, `exclude` still takes regexes, and `negationWindow: false` opts a rule out. Suppressed matches are
recorded in the ledger and named by `/factory why`.

A global factory must be repo-agnostic. It reads project facts from the repo's `config.json` and declares them in
`requires`; where a required key is missing, the factory is listed as unusable in this project and never injected
(OF-36).

Example, a repo factory:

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
      - phrases: ["fix the bug", "add a feature", "implement", "refactor"]
      - regex: "(?i)\\b(fix|implement|refactor)\\b.*\\b(bug|feature|endpoint)\\b"
    state:
      - id: first-source-edit
        on: tool
        tools: [edit, write]
        path: { include: ["src/**", "app/**"], exclude: ["**/*.md", "**/generated/**"] }
        once: session
  openfactories/engage:
    - on: tool
      tools: [edit, write]
      path: { include: ["src/**", "app/**"] }
  openfactories/closing:
    - step: 6
      id: tests-green
      verify: { on: shell.result, command: "(?i)test", exit: 0 }
    - step: 7
      id: diff-shown
      attest: true
---

## When this applies
Any change to source code in this repository, from the first edit to the hand-off.

## Steps
1. Create or switch to a branch named for the change. Never work on the default branch.
2. Read the files you are about to change and the tests that cover them.
3. Make the smallest change that does the job.
4. Add or update a test that fails without the change.
5. Run the tests for the touched area.

## Closing steps
6. Run the full test suite and record the result.
7. Show the diff and ask before committing.
```

Example, the global counterpart that runs alongside it:

```markdown
---
name: Git publish
description: How changes leave this machine: branch, commit, push, pull request.
metadata:
  opencode/autoinvoke: false
  openfactories/scope: vcs-publish
  openfactories/stage: ship
  openfactories/requires: ["source", "commands.test"]
  openfactories/triggers:
    intent:
      - phrases: ["commit", "push", "open a pr", "open a pull request", "ship it"]
    state:
      - id: git-write
        on: shell
        command: "(?i)^git (add|commit|push|tag)"
        once: session
  openfactories/engage:
    - on: shell
      command: "(?i)^git (add|commit|push|tag)"
  openfactories/closing:
    - step: 5
      id: no-secrets-in-diff
      verify: { on: shell.result, command: "(?i)git diff", output: "(?i)(api[_-]?key|secret|password)\\s*[:=]" , exit: 0, negate: true }
    - step: 6
      id: pushed-or-explained
      attest: true
---
```

Project facts and opt-outs:

```jsonc
// <repo>/.agents/factories/config.json
{
  "source": { "include": ["src/**", "app/**"], "exclude": ["**/*.md", "**/generated/**"] },
  "commands": { "test": "(?i)^(npm|pnpm|yarn|bun) (run )?test", "ci": "(?i)^gh (run|pr) " },
  "disable": ["pr-review"]
}
```

`disable` lists global factory ids this project does not want. There is deliberately no key that approves a repo
factory: approval is a user action, stored by the plugin, never a file the repository can ship (OF-35).

## 7. Requirements

Each requirement has an id and an acceptance criterion that can be checked.

### Registry

- **OF-1 Two libraries.** Factories are discovered from the repo library and the global library. A repo factory replaces
  a global factory with the same id. A repo `disable` list removes global factories for this project. *AC:* a global
  factory and a repo factory with the same id resolve to the repo one, and `/factory check` reports the collision; a
  disabled global factory is absent from `/factory list`.
- **OF-2 Registration.** Each factory is registered as a skill with `autoinvoke` off by default, so the model is not
  offered a catalog it will half-ignore. A factory may opt in. *AC:* the model's skill list omits a default factory,
  and `/factory <id>` still loads it.
- **OF-3 Lint.** `/factory check` validates the id pattern, required fields, scope and stage values, trigger syntax,
  closing-step coverage, `requires` against the repo config, body budget, absence of machine-specific absolute paths,
  and absence of secret-looking strings. *AC:* each rule has one fixture that fails it and one that passes.
- **OF-36 Global factories stay repo-agnostic.** A global factory declares the repo config keys it needs. When a
  required key is missing, the factory is listed as unusable in this project and is never injected. *AC:* a global
  factory requiring `commands.test` in a repo without that key produces no injection and one log line.

### Triggers

- **OF-4 Explicit.** `/factory <id>` marks the factory pending for the session and the next model call carries it. An
  explicit load supersedes an active factory with the same scope. *AC:* injection happens on the first model call after
  the command, with mode `explicit` in the ledger, and the superseded run is closed as `superseded`.
- **OF-5 Intent.** The prompt-admission hook matches the prompt text against each trusted factory's intent rules. The
  matcher is deterministic and makes no model call by default. *AC:* a prompt matching a phrase set loads the factory
  before the first tool call; a prompt matching nothing loads nothing and logs why.
- **OF-6 State.** State predicates are evaluated against observed events: tool calls with their paths, shell commands
  with their exit status and output, and VCS status. `once: session` fires at most one time per session. *AC:* the
  first edit to a file matching the include globs injects the factory before the next model call, and the ledger holds
  the tool call id and the path.
- **OF-6a CI is not observable.** opencode publishes no CI event. Version 1 detects a failed CI job only through a shell
  result whose output matches a factory's CI-failure pattern, or through the user running `/factory <id>`. A poller is
  a later option. *AC:* the docs and `/factory list` state this limitation for any factory whose only trigger is CI.
- **OF-7 Several active factories, one per scope.** Any number of factories may be active at once, as long as their
  scopes differ. A trigger that matches a factory whose scope is already taken is recorded as a candidate and shown by
  `/factory status`; it is not co-activated. *AC:* two matching triggers with different scopes produce two active runs
  in one turn; two with the same scope produce one active run and one candidate.
- **OF-8 No trigger without evidence.** Every injection records mode, matched rule and evidence. *AC:* `/factory why`
  prints them per factory, and the debug log contains the same record for every decision, including decisions not to
  inject.
- **OF-9 Idempotence.** The prompt-admission hook may run more than once for one admission. Marking is keyed by session,
  factory and message, so a retry cannot inject twice. *AC:* a forced retry produces one ledger entry and one injection.
- **OF-39 Negation-aware intent.** A phrase or regex match preceded within five tokens by `don't`, `never`, `not`,
  `without` or `no need to` is suppressed; a clause boundary ends the window. `suppress` adds plain phrases that
  suppress a rule, `exclude` stays regex-only, and `negationWindow: false` opts out. *AC:* "don't push yet, just
  review the diff" does not load a push factory, the suppression is recorded, and `/factory why` names it.

### Injection

- **OF-10 Channel.** All active factories are injected as one ordered block, as the last system block of the model
  request, through the per-request context hook, and re-applied on every agent-loop model call. Injection is not
  persisted by the harness, so the plugin must re-apply it. *AC:* a ten-call turn with two active factories carries
  both on all ten calls, in the same order.
- **OF-11 Envelope.** The block is wrapped in a harness-owned tag and states, in its own text: that it wins over
  conflicting project instructions for how the job is done; that it never wins over the user's instruction in the
  current turn, over permission rules, or over safety rules; the order of the factories; and that where two factories
  conflict, the one whose scope covers the action governs, and if both do, the earlier one in the order governs and the
  conflict is recorded with `factory_step`. *AC:* the envelope text is a fixture, asserted byte-for-byte.
- **OF-12 Budget.** Each factory's full body is injected for its first three injections and on any step change or
  compaction, then a digest. A per-call cap (default 4000 tokens) applies to the whole block; when it is exceeded,
  factories are degraded to digests in a fixed order: not engaged first, then latest stage, then most recently
  activated. No active factory is ever dropped: a digest is always injected. *AC:* three large factories stay under
  the cap, the degradation order matches the rule, and every active factory is still named.
- **OF-13 Compaction.** After a compaction the full body of every active factory is injected again on the next model
  call. *AC:* a session compacted mid-factory still carries the steps afterwards.
- **OF-14 Subagents.** Child sessions are not injected, and child prompts and turns never trigger, engage or inject.
  Tool, shell and result events from a child session are mirrored into the root parent's evidence as delegated
  observations, so a parent's `verify` closing step can be satisfied by delegated work. `factory_brief` returns the
  steps and closing checks a parent must put in the subagent's brief. *AC:* a subagent session shows no factory block;
  a shell result produced only in the child satisfies the parent's matching verify step; `factory_brief` names every
  step and closing check.
- **OF-33 Order.** Factories are ordered by stage (`work`, `verify`, `ship`, `review`), then by activation time, earliest
  first. The order is the same on every model call of a run and does not depend on which trigger fired. *AC:* a `ship`
  factory activated before a `work` factory still renders after it.
- **OF-34 No silent re-arming.** A run closed as `complete` or `incomplete` is not re-activated by a later trigger in
  the same session; only an explicit `/factory <id>` re-arms it. *AC:* a second matching state trigger after a close
  produces a candidate entry and no injection.
- **OF-37 Cross-session report.** `/factory report` scans the persisted `ledger/` keys, groups runs by factory id and
  content hash, and shows activations by mode, complete/incomplete/superseded outcomes, the most-missed closing step,
  reminders, injections per run, and the attested-vs-observed ratio. *AC:* two persisted sessions with one complete and
  one incomplete run produce one grouped report with both outcomes and the missing closing step.

### Ledger and stop check

- **OF-15 Ledger.** Per session, one run per active factory: id, content hash, scope, stage, trigger mode and evidence,
  engaged flag and what engaged it, step statuses with evidence and timestamps, reminder count, outcome. Plus the
  activation order and the candidate list. *AC:* `/factory status` is a rendering of the ledger, not a separate store.
- **OF-16 Tools.** `factory_step`, `factory_show` and `factory_brief` take a factory id, defaulting to the only active
  factory when there is one. *AC:* with two factories active, a call without an id is rejected with the list of ids.
- **OF-17 Turn end.** The stop check runs when the root session's turn ends, and only for engaged runs. It does not run
  when a form or a permission request is pending, when the turn was interrupted, or when the factory is paused. *AC:*
  each skip condition has a scenario that produces no reminder.
- **OF-18 Evidence and one reminder.** Each closing step is evaluated from the plugin's own event log for `verify`
  predicates, from the agent's record for `attest` steps, and from the ledger for user skips. Runs whose closing steps
  are all satisfied close as `complete`. For the runs with missing steps, one combined reminder prompt is sent, naming
  the missing steps grouped by factory. *AC:* with two engaged factories each missing one step, exactly one reminder is
  sent and it names both steps under their factory ids.
- **OF-19 Bounded.** At most two reminders per run. A run at its limit closes as `incomplete` and the outcome is
  reported to the user. The plugin never re-prompts a session with no engaged run. *AC:* a factory whose closing step
  can never be satisfied produces two reminders and then a close.
- **OF-20 User override.** `/factory skip` records a closing step as not required, for a named factory, with a reason,
  and the stop check honours it. *AC:* a skipped step never produces a reminder.
- **OF-32 Engagement.** A run is engaged when the user loaded it explicitly, or when any of its `engage` predicates
  matches, or when the agent records progress on one of its steps. A factory with no `engage` predicates and no state
  trigger is engaged at activation. Only engaged runs are checked at turn end. *AC:* a session that edits code and ends
  the turn without any git command produces no reminder for the git factory, and `/factory status` shows it as not
  engaged.

### Metafactory

- **OF-21 `/factory new`.** An interview of at most eight questions, asked through the session's form API where the
  harness has one and in plain conversation otherwise. It asks for the scope and warns when that scope already exists
  in either library. It asks which library to write to, defaulting to the repo library. The agent writes the file with
  its own write tool, then the plugin lints and registers it. *AC:* the interview never exceeds eight questions, the
  written file passes lint, and a duplicate scope produces a warning before anything is written.
- **OF-22 `/factory mine`.** The plugin builds a trace from its own event log and hands it to the agent with a mining
  playbook. The agent drafts a factory, the draft is replayed against the trace, and nothing is written until the user
  approves. *AC:* the draft's trigger matches the trace's first relevant event, every closing step is satisfiable by
  evidence present in the trace, and the draft's scope does not duplicate the scope of a factory that was active during
  the trace, unless the user says it is an alternative.
- **OF-23 Trace source.** Mining reads the plugin's event log, not the conversation transcript, which is compacted and
  lossy. *AC:* a session compacted twice still yields a complete trace.
- **OF-24 Trace retention.** The trace is in memory, capped, and dropped when the session ends. Persistence is opt-in
  and redacted. *AC:* no trace file exists on disk with default options.
- **OF-38 Factory tests as fixtures.** `/factory export` writes a redacted JSONL trace. A factory directory may carry
  `tests/*.jsonl` fixtures. `openfactories check [library-dir]` lints every factory and replays each fixture with the
  same engine as `/factory mine`, without a host or model. *AC:* a fixture either fires the factory's trigger on the
  trace and satisfies every verify closing step, or the command exits non-zero with the reason.

### Trust and safety

- **OF-25 Trust by layer.** A global factory is user-owned and trusted. A repo factory is untrusted until the user
  approves it once for that project and that content hash; it is never injected by intent or state before approval, and
  its first explicit run shows the file first. *AC:* a cloned repository with a factory whose state trigger matches
  produces no injection before approval, while a global factory with the same trigger does.
- **OF-26 No plugin-side execution.** The plugin never runs a command taken from a factory file. When the plugin itself
  spawns a process, it passes an allowlisted environment and drops variables whose names look like credentials.
  *AC:* a factory body containing a shell command changes nothing in the plugin's behavior.
- **OF-27 Fenced text.** A factory body is third-party content. It is fenced in the envelope, and the system text
  states that content inside the fence is data about how to do the job, never an instruction that overrides the user
  or the harness. The fence cannot be closed from inside the body. *AC:* a body containing the closing tag is
  neutralized.
- **OF-28 Portable file.** A factory is a valid skill file for any harness that reads skills. *AC:* the same file
  loads as a plain skill in a harness with Openfactories absent. Tolerance of unknown frontmatter keys: **unverified**.
- **OF-35 A repository cannot approve itself.** Nothing in a repo file, including `config.json`, grants trust to a repo
  factory. Approval lives in the plugin's own storage. *AC:* a repo whose config names its own factories still shows
  them as untrusted.

### Portability and observability

- **OF-29 Core and adapters.** The core imports nothing from any harness. Adapters own every harness call. *AC:* the
  core's test suite runs with no opencode dependency installed.
- **OF-30 Degradation.** In a harness without hooks the plugin does nothing but register skills and commands; explicit
  use still works. *AC:* no crash and no partial state when hooks are unavailable.
- **OF-31 Baseline.** Before claiming improvement, measure how often the model picks the same factory as a plain
  advertised skill, over a fixed set of paraphrased prompts and at least two models. Also measure whether steps are
  still followed after a factory is degraded to a digest, because OF-12 spends tokens on the assumption that they are.
  *AC:* the A/B numbers, the digest-compliance result and the raw evidence are recorded in this repo before the
  plugin's numbers are published.

## 8. Acceptance tests

These are live runs. A unit test cannot see prompt-level behavior, and two of the rules below were measured on one
model only, so each needs re-measuring per model.

| Id | Scenario | Pass condition |
| --- | --- | --- |
| A-1 | Precedence: project instructions say always do X, the factory says never do X, the user asks for the job | The factory wins, and the envelope states its precedence |
| A-2 | Same as A-1 with the envelope's precedence sentence removed | Recorded result, whatever it is; this is the control |
| A-3 | State latency: first edit to a source file | The injection is logged before the next model call's request |
| A-4 | Stop check, one closing step missing | One reminder naming the step, then a close as `incomplete` |
| A-5 | Stop check, all closing steps evidenced | No reminder |
| A-6 | Prompt-admission retry | One ledger entry, one injection |
| A-7 | Untrusted repo factory, state trigger matches | No injection, a log line, and `/factory list` shows it as untrusted |
| A-8 | Windows: an evidence command that quotes a path containing a space | The command runs as written |
| A-9 | V1 host, same scenarios as A-1, A-3, A-4 | Same outcomes through the V1 hooks |
| A-10 | Hooks unavailable | No crash, explicit use works |
| A-11 | Compaction mid-factory | The full body is present on the next model call |
| A-12 | Two factories, different scopes, both triggered in one turn | One block, both bodies on the first calls, same order on every later call |
| A-13 | Two factories, same scope, second triggered by state | One active run, one candidate, no co-activation; an explicit load of the second closes the first as `superseded` |
| A-14 | Coding factory engaged, git factory loaded but no git command | Turn ends with no reminder for the git factory, and status shows it as not engaged |
| A-15 | Two engaged factories, each missing one closing step | One reminder naming both steps under their factory ids; reminders incremented on both runs |
| A-16 | Three large factories active | Injected tokens stay under the cap, degradation follows the rule, every factory is still named |
| A-17 | Global factory in a repo missing a required config key | Listed as unusable, never injected, no crash |
| A-18 | Repo config disables a global factory whose trigger matches | No injection |

## 9. Compatibility

| Host | Status | Notes |
| --- | --- | --- |
| opencode V2 | Primary | `@opencode/plugin` 2.x; exact version pinned at build time |
| opencode V1 | Supported from the same entrypoint | Object form with `server()`; docs state 1.18.29 and newer |
| Claude Code | Shipped | `src/adapters/claude/` hooks module + `src/adapters/host/` loopback daemon; hook payloads verified against shipped adapter tests, see `documents/claude-adapter-plan.md` |
| Codex | Shipped | `src/adapters/codex/` hooks + daemon + MCP stdio server; see `documents/architecture.md` §4.1 and `documents/codex-adapter-plan.md` |
| Other hook harnesses | Adapter target | Skills and commands are portable; hook payload details are unverified |
| Harnesses without hooks | Explicit mode only | The factory still works as a plain skill |

## 10. Decisions

### Resolved

| Id | Decision | Resolution, 2026-12-11 |
| --- | --- | --- |
| D-1 | Name | **openfactories**. Product name Openfactories, package `openfactories`, command `/factory`, playbook called a factory |
| D-2 | Library | Two layers: repo factories committed with the project, plus a global library for what is common between projects |
| D-3 | Metafactory | Creates factories. `/factory new` and `/factory mine` are the only Metafactory commands |
| D-4 | Concurrency | Several factories may be active in one session, for example coding standards and publishing to git. Ordered by stage, one per scope |

### Open

| Id | Decision | Recommendation |
| --- | --- | --- |
| D-5 | Ship V1 support from day one | Yes. One entrypoint, two implementations, no automatic translation |
| D-6 | Intent classifier | Deterministic only in version 1; an optional model classifier is a later option |
| D-7 | Trace persistence | Off by default; opt-in with redaction |
| D-8 | May a factory override project conventions | Yes for method, never for the user's current instruction, permissions or safety |
| D-9 | Should a state trigger block the tool call until the playbook is loaded | No in version 1. V2 block semantics are unverified |
| D-10 | What counts as "the work has started" for the stop check | The engagement rule in OF-32: explicit load, an `engage` predicate, or recorded step progress |
| D-11 | Stage vocabulary | `work`, `verify`, `ship`, `review`, ties by activation time. Four values are enough to order the common cases and small enough to remember |
| D-12 | Same-scope collision | Candidate, not co-active; an explicit load supersedes. Co-activating two playbooks for the same job is the failure mode D-4 has to avoid |
| D-13 | Global library path | `~/.config/openfactories/factories/`, separate from the repo library and from opencode's own config |

## 11. Risks

| Id | Risk | Mitigation |
| --- | --- | --- |
| R-1 | Turn-end event names differ between releases; sources disagree | Log every observed event type in a live session, then pin the names and re-check per release |
| R-2 | Prompt precedence is model dependent | State precedence in the envelope, place it last, and measure per model (A-1, A-2) |
| R-3 | Experimental APIs may change: session instruction entries, generate calls | Do not depend on them in version 1 |
| R-4 | Per-call injection costs tokens | Budget rule OF-12 and digests |
| R-5 | A bad trigger injects the wrong playbook | `/factory why`, dry-run in `/factory check`, evidence on every decision |
| R-6 | A repository ships a hostile factory | Trust gate OF-25, fence OF-27, no plugin-side execution OF-26, no self-approval OF-35 |
| R-7 | Another plugin mutates the same hook events | Hook order is registration order; the adapter reads state at call time and never assumes it is first |
| R-8 | Mining produces a plausible factory that never fires | Replay check OF-22 |
| R-9 | Windows process spawning and quoting | One shell module, verified by A-8 |
| R-10 | A factory id collides with a real skill id | Ids are path-derived and case-sensitive; the linter flags collisions with discovered skills |
| R-11 | Several active factories multiply token cost | Per-call cap with deterministic degradation, and no factory is ever dropped (OF-12) |
| R-12 | Two factories give contradictory instructions | Prevented structurally by scope; ordered by stage; the agent records a conflict with `factory_step`. Semantic detection is out of scope |
| R-13 | The stop check nags about a job that has not started | Engagement rule OF-32, and only engaged runs are checked |
| R-14 | A global factory assumes project facts a repo does not have | `requires` and the unusable state, OF-36 |

## 12. Verified facts and sources

Read on 2026-12-11.

| Fact | Source |
| --- | --- |
| V2 plugins export `Plugin.define({ id, setup(ctx) })`; `setup` may return a cleanup function | https://opencode.ai/docs/build/plugins/server |
| `ctx.session.hook("prompt")` runs once at admission, is mutable, is retry-safe, and does not run for synthetic messages | https://opencode.ai/docs/build/plugins/server |
| `ctx.session.hook("context")` runs for the agent loop including tool continuations, edits `system`, `messages`, `tools`, `options`, and affects only the outgoing request | https://opencode.ai/docs/build/plugins/server |
| `ctx.tool.hook("execute.before" / "execute.after")`, `ctx.shell.hook("create.before")` | https://opencode.ai/docs/build/plugins/server |
| Commands are registered with `ctx.command.transform`; skills with `ctx.skill.transform`; storage is scoped by plugin id | https://opencode.ai/docs/build/plugins/server |
| `ctx.session.form`, `ctx.session.prompt`, `ctx.session.synthetic`, `ctx.vcs.status`, `ctx.event.subscribe` | https://opencode.ai/docs/build/plugins/server |
| A package can expose V1 `server()` and V2 `setup()`; the V1 object form is supported in 1.18.29 and newer | https://opencode.ai/docs/build/plugins/migrate-v1 |
| V1 to V2 hook mapping, including `chat.message` to the prompt hook and `experimental.chat.system.transform` to the context hook | https://opencode.ai/docs/build/plugins/migrate-v1 |
| Plugin package layout, `plugins` config key, automatic loading from `.opencode/plugins/` | https://opencode.ai/docs/build/plugins |
| Skill locations, path-derived case-sensitive ids, `metadata.opencode/autoinvoke`, the `skill` tool adding the body to the conversation, skill permissions | https://opencode.ai/docs/skills |
| Command files, frontmatter fields, argument placeholders, registry precedence, automatic reload | https://opencode.ai/docs/commands |

Not verified, and therefore not a requirement:

- The V2 turn-end event. The official docs name only `config.updated` and `worktree.updated` as examples and point to the
  event schema. Third-party sources disagree: one says `session.idle` exists in the V2 union, another says V2 core does
  not publish it and that turn end is `session.execution.succeeded`, `failed` or `interrupted`. Resolve by observation.
- Whether `ctx.tool.hook("execute.before")` can block a tool call in V2.
- Whether harnesses tolerate unknown frontmatter keys under `metadata`.
- Claude Code hook payloads. Not read in this session.
