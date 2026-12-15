# Contributor map

Practical orientation for a new contributor. The contract is [`specsheet.md`](./specsheet.md) (requirement ids are
`OF-n`) and the wiring is [`architecture.md`](./architecture.md). This page tells you where code lives, where to make
common changes, which tests cover them, and how to verify a change.

## Repository layout

| Path | What lives there |
| --- | --- |
| `src/index.ts` | The single package entrypoint: V2 `Plugin.define` and V1 `server()` together, plus core re-exports. |
| `src/core/openfactories.ts` | The `Openfactories` engine. `handle()` receives normalized `Observed` events, runs intent/state triggers and engagement, persists ledgers, injects on `contextInjection()`, runs `turnEnd()`, and implements `command()`, `factoryStep()`, `factoryShow()` and `factoryBrief()`. Cohesive command/evidence/injection helpers live in `src/core/commands/`, `evidence.ts`, `decision.ts` and `injection.ts`. |
| `src/core/types.ts` | Harness-neutral contracts: `Observed`, `CoreHost`, `Factory`, `Predicate`, `IntentRule`, `Run`, `SessionLedger`, `RepoConfig` and core options. |
| `src/core/event-dispatch.ts` | Dispatch table by `Observed.kind`; turn counter and interrupted-turn flag. |
| `src/core/factory/parse.ts` | Frontmatter/body parser, predicate/intent/closing parsing and lint rules. |
| `src/core/factory/registry.ts` | Repo, global and builtin libraries; precedence, `disable`, `requires`, trust and lint state. |
| `src/core/triggers/intent.ts` | Deterministic negation-aware intent matcher: `matchIntent` and `explainIntent`. |
| `src/core/triggers/state.ts` | Shared predicate evaluator (`evaluatePredicate`, `evaluateAny`) for `tool`, `shell`, `shell.result` and `vcs`. |
| `src/core/ledger/ledger.ts` | Session ledger state machine: run activation, scope filter, `once`, engagement, steps, candidates. |
| `src/core/ledger/closing.ts` | Closing-step evaluation, stop check, reminders and completion/incomplete reports. |
| `src/core/ledger/persistence.ts` | Ledger load/migrate/save with corrupt-ledger backup and memory fallback. |
| `src/core/inject/render.ts` | Fence/envelope text, full and digest rendering, ordering table, token budget and degradation. |
| `src/core/trace/trace.ts` | In-memory trace ring buffer, redacted JSONL export and fixture parsing. |
| `src/core/metafactory/metafactory.ts` | `/factory new` interview spec, `/factory mine` playbook and draft replay. |
| `src/core/check.ts` + `src/cli.ts` | Host-free `openfactories check` CLI: lint a library and replay `tests/*.jsonl`. |
| `src/core/report.ts` | Cross-session `/factory report` over persisted ledgers via `storage.scan`. |
| `src/core/render.ts`, `redact.ts`, `text.ts`, `glob.ts`, `paths.ts`, `regex.ts`, `jsonc.ts` | Command output rendering, redaction, terminal-safe text, glob/path/regex helpers and JSONC parsing. |
| `src/core/shell/shell.ts` | The only module in core that spawns a process; safe environment and Windows-safe command lines. |
| `src/adapters/opencode-v2.ts` / `opencode-v1.ts` | OpenCode V2 and V1 adapters; hooks and events map to `Observed` and `CoreHost`. |
| `src/adapters/claude/register.ts` | Claude Code hooks module (no Node APIs). Built into `plugin/hooks/register.js`; declarations are in the type-only `src/adapters/claude/types.ts`. |
| `src/adapters/claude/events.generated.ts` | Generated event builders; never edit by hand. Regenerate with `node scripts/gen-claude-events.mjs`. |
| `src/adapters/host/` | Claude Code host daemon, protocol, storage, validation, skills and CLI helpers. |
| `src/adapters/codex/` | Codex adapter (hooks, payload normalization, tools, command execution, output) plus daemon, discovery, MCP server, state, skills, storage and validation. |
| `src/adapters/hostkit/` | Shared adapter plumbing: observed event parsing, credential scrubbing, daemon spawn, file storage. |
| `src/bin/` | Process entrypoints for host, hook and MCP binaries. |
| `factories/` | Shipped factories (`metafactory-new`, `metafactory-mine`) and the shipped replay fixture example. |
| `plugin/` | Generated Claude Code plugin tree and manifest. Do not edit generated files by hand. |
| `codex/` | Codex install samples, hooks, prompt file and verification notes. |
| `scripts/` | Build/generation scripts, package verification and `check-docs.mjs`. |
| `tests/` | Vitest suites; `tests/live/*.mjs` are expensive live runs, not part of `npm test`. |
| `docs/` | Spec, architecture, acceptance evidence, baseline, adapter plans and this map. |

## Main runtime path

1. **Host event to core.** `src/index.ts` loads `src/adapters/opencode-v2.ts` and `src/adapters/opencode-v1.ts`.
   Claude and Codex own separate adapters and daemons. Every adapter translates host hooks/events into the normalized
   `Observed` union in `src/core/types.ts` and calls `Openfactories` methods.
2. **Event intake.** `Openfactories.handle()` in [`src/core/openfactories.ts`](../src/core/openfactories.ts) initializes
   registry/trust/storage, accepts root-session events, drops child prompts and turns, mirrors child tool/shell/result
   events into the root parent as delegated evidence, appends to the trace and evidence log, then dispatches by kind
   (`src/core/event-dispatch.ts`).
3. **Intent path.** A `prompt` event reaches `handlePrompt()`: refresh the registry, run `explainIntent()` over each
   trusted, usable factory, dedupe prompt admission by session/factory/message key (OF-9), apply the scope rule through
   `activate()` (OF-7), and record matched or suppressed intent evidence for `/factory why` (OF-8, OF-39).
4. **State and engagement path.** `tool`, `shell`, `result` and `vcs` events reach `processEvent()`: sample VCS on tool
   and shell events, evaluate state predicates with `once` handling (OF-6), activate or record a candidate, and evaluate
   `engage` predicates for active runs (OF-32). A closed run is not re-armed by a trigger (OF-34).
5. **Injection.** The adapter's context hook calls `contextInjection(sessionID)`. It applies a pending compaction reset,
   renders active runs with `renderInjection()` from [`src/core/inject/render.ts`](../src/core/inject/render.ts)
   (stage/activation order, envelope, full body then digest, per-call cap and degradation), marks injection counts and
   returns the block or `null`. Child sessions are always refused (OF-14).
6. **Turn end.** The adapter calls `turnEnd(sessionID)`. It skips interrupted turns, pending input and children, closes
   timed-out unengaged runs as abandoned, then runs `stopCheck()` from
   [`src/core/ledger/closing.ts`](../src/core/ledger/closing.ts): engaged runs have `verify` steps checked against the
   plugin's own observations, `attest` steps against agent records and skips against the ledger; all-complete runs close
   `complete`, exhausted runs close `incomplete`, and at most one combined reminder is returned per stop check
   (OF-17 to OF-20).
7. **Commands and tools.** `Openfactories.command()` handles `/factory ...`; `factoryStep`, `factoryShow` and
   `factoryBrief` implement the model tools. `/factory report` scans persisted `ledger/` keys through `storage.scan`
   (`src/core/report.ts`, `src/core/ledger/persistence.ts`); `/factory export` writes redacted JSONL
   (`src/core/trace/trace.ts`). The host-free CLI in `src/cli.ts` calls `checkFactoryLibrary()` in `src/core/check.ts`.

## Where to add common changes

### State predicate

- Add or extend fields in `Predicate`/`Requirement` in `src/core/types.ts` if the existing schema is not enough.
- Parse, normalize and lint the fields in `src/core/factory/parse.ts` (`parsePredicate`, `parseRequirement`,
  `parseFactory`) and keep `src/core/factory/registry.ts` config defaults in mind.
- Add the evaluation branch to `PREDICATE_EVALUATORS` in `src/core/triggers/state.ts` and update `describePredicate()`.
- Ensure the event fields exist on `Observed` in `src/core/types.ts` and that each adapter emits them; update validation
  in `src/adapters/host/validate.ts`, `src/adapters/codex/validate.ts` and `src/adapters/hostkit/observed.ts` if the
  event shape changes.
- Closing `verify` predicates reuse the same evaluator, so a new predicate kind also affects closing checks.
- Tests: `tests/triggers.test.ts` (state predicates), `tests/factory.test.ts`, `tests/core.test.ts`, and adapter suites
  when adapters change (`tests/adapter-v2.test.ts`, `tests/adapter-v1.test.ts`, `tests/codex-adapter.test.ts`,
  `tests/claude-adapter.test.ts`).
- Spec/docs: OF-6, OF-8, OF-15, OF-18, OF-32 in `docs/specsheet.md`; update `README.md` predicate table and
  `docs/architecture.md` §8 when the shape changes.

### Intent feature

- Extend `IntentRule` in `src/core/types.ts`, then parsing/lint in `src/core/factory/parse.ts` (`parseIntent`).
- Change `src/core/triggers/intent.ts`; keep `matchIntent` and `explainIntent` consistent because replay and
  `/factory check` use the same matcher. Never add a second replay matcher.
- Wire ledger recording/explanation in `src/core/openfactories.ts` (`handlePrompt`, suppression recording) and
  `src/core/render.ts` (`/factory why`) if the feature needs visibility.
- Tests: `tests/triggers.test.ts` (intent matcher), `tests/factory.test.ts`, `tests/core.test.ts` (intent mode),
  `tests/regex.test.ts` / `tests/regex-safety.test.ts` for pattern changes, `tests/ledger.test.ts` for session state.
- Spec/docs: OF-5, OF-8, OF-9, OF-39 in `docs/specsheet.md`; update `README.md` and `docs/architecture.md` §8.

### Closing predicate and stop check

- Validate/parse closing steps in `src/core/factory/parse.ts` (`parseClosing`); the predicate vocabulary is shared, so
  predicate changes belong in the state section above.
- Change evaluation or reminder policy in `src/core/ledger/closing.ts` (`evaluateRun`, `stopCheck`, `reminderText`,
  `reportComplete`, `reportIncomplete`) and step/run transitions in `src/core/ledger/ledger.ts`.
- Step recording, skipping and tool surfaces live in `src/core/openfactories.ts` (`factoryStep`, `turnEnd`) and
  `src/core/commands/session.ts` (`skip`/pause/off resolution). A `verify` step must close only on observed evidence;
  `attest: true` is the explicit weaker path. Do not weaken this in core, tests or adapters.
- Tests: `tests/closing.test.ts` (closing evaluation and reports), `tests/core.test.ts` (stop check, tools),
  `tests/evidence.test.ts`, `tests/delegation.test.ts` (child evidence), `tests/ledger.test.ts`,
  `tests/ledger-persistence.test.ts`, `tests/ledger-restore.test.ts`, `tests/report.test.ts`.
- Spec/docs: OF-15 to OF-20, OF-32, OF-33, OF-34, OF-37 in `docs/specsheet.md`; update `README.md` and
  `docs/architecture.md` §5.5 and §6. OF-6a is the documented CI limitation.

### Host adapter

- Implement the `CoreHost` surface in `src/core/types.ts` and normalize host events to `Observed`; adapters own every
  host call. Follow an existing adapter under `src/adapters/`:
  - OpenCode: `opencode-v2.ts` and `opencode-v1.ts`; both are needed from `src/index.ts` when core behavior changes.
  - Claude Code: `src/adapters/claude/register.ts` plus the host daemon in `src/adapters/host/`.
  - Codex: `src/adapters/codex/` (`adapter.ts`, `daemon.ts`, `hook-client.ts`, `mcp.ts`, `discovery.ts`,
    `state.ts`, `storage.ts`, `skills.ts`, `validate.ts`).
- Put new process entrypoints in `src/bin/` and add any bin mapping in `package.json` (coordinate before editing
  package metadata). Reuse `src/adapters/hostkit/*` for shared observed parsing, environment scrubbing, spawn and file
  storage.
- Validate request payloads with `validate.ts` and keep hooks fail-open: log the error and let the host continue.
- Tests: `tests/adapter-v1.test.ts`, `tests/adapter-v2.test.ts`, `tests/claude-adapter.test.ts`,
  `tests/claude-events.test.ts`, `tests/claude-host.test.ts`, `tests/claude-trust-store.test.ts`,
  `tests/codex-adapter.test.ts`, `tests/codex-discovery.test.ts`, `tests/codex-hook.test.ts`,
  `tests/codex-logging.test.ts`, `tests/codex-mcp.test.ts`, `tests/codex-skills.test.ts`,
  `tests/codex-validate.test.ts`, `tests/host.test.ts`, `tests/host-cli.test.ts`, `tests/daemon-dedup.test.ts`,
  `tests/bin-aliases.test.ts`, `tests/bin-entrypoints.test.ts`, `tests/bin-mcp.test.ts`.
- Spec/docs: OF-29 (core harness-neutral), OF-30 (degradation without hooks), OF-14 (child sessions), OF-17 (turn end),
  OF-25/OF-35 (trust), OF-26/OF-27 (safety), plus host-specific fidelity notes in
  [`claude-adapter-plan.md`](./claude-adapter-plan.md) and [`codex-adapter-plan.md`](./codex-adapter-plan.md).

### Storage backend

- Implement the `CoreHost["storage"]` contract in `src/core/types.ts`: `get`, `set`, `remove`, and optional `scan`.
  `scan` must return entries sorted lexicographically with an exclusive `after` cursor (`next` is the last returned
  key) because `/factory report` reads persisted ledgers through it (`src/core/report.ts`,
  `src/core/ledger/persistence.ts`; OF-37).
- Existing implementations: `src/adapters/host/storage.ts`, `src/adapters/codex/storage.ts` and
  `src/adapters/hostkit/storage.ts`. Keep writes atomic (temp file plus rename), confine keys to the storage root, use
  owner-only where appropriate, and let storage errors fall back to memory with a log line rather than break a turn.
- Trust is stored in the `trust` key, never in repository files; an approval binds factory id and content hash (OF-25,
  OF-35).
- Tests: `tests/storage-contract.test.ts`, `tests/storage-security.test.ts`, `tests/ledger-persistence.test.ts`,
  `tests/ledger-restore.test.ts`, `tests/ledger-redaction.test.ts`, `tests/session-epoch.test.ts`,
  `tests/report.test.ts`, `tests/trust-hash.test.ts`, `tests/claude-trust-store.test.ts`,
  `tests/daemon-dedup.test.ts`, `tests/versions.test.ts`.
- Spec/docs: OF-15, OF-24, OF-25, OF-35, OF-37, OF-38; `docs/architecture.md` §11.

### CLI and `/factory` command

- Add a `/factory` subcommand to the switch in `Openfactories.command()` in `src/core/openfactories.ts` and put
  cohesive handlers/output helpers under `src/core/commands/` or `src/core/render.ts`/`src/core/report.ts`. Keep
  state-changing subcommands gated by the user's own prompt where the Codex adapter requires it
  (`src/adapters/codex/adapter.ts`, `codex/prompts/factory.md`).
- Add or change the host-free CLI in `src/cli.ts` and `src/core/check.ts`; the published bin points at `dist/cli.js`,
  so build before running `node dist/cli.js ...` or `npm run check:factories`.
- Tests: `tests/core.test.ts`, `tests/metafactory-commands.test.ts`, `tests/metafactory.test.ts`,
  `tests/report.test.ts`, `tests/check.test.ts`, `tests/cli.test.ts`, `tests/exports.test.ts`,
  `tests/codex-mcp.test.ts`, `tests/tool-registry.test.ts`.
- Spec/docs: commands table in `docs/specsheet.md` §5 and OF-3, OF-4, OF-15 to OF-20, OF-21 to OF-24, OF-37, OF-38;
  update the command table in `README.md`.

## Test map

| Area | Main test files | Requirement ids |
| --- | --- | --- |
| Factory format, lint, shipped library | `tests/factory.test.ts`, `tests/frontmatter-fields.test.ts`, `tests/shipped.test.ts`, `tests/glob.test.ts`, `tests/regex.test.ts`, `tests/regex-safety.test.ts`, `tests/jsonc.test.ts` | OF-3, OF-28, OF-36 |
| Registry, config, trust | `tests/registry.test.ts`, `tests/trust-hash.test.ts`, `tests/canonical-key.test.ts`, `tests/runtime-config.test.ts`, `tests/versions.test.ts`, `tests/harness-neutral.test.ts` | OF-1, OF-2, OF-25, OF-35, OF-36 |
| Intent, state, engagement | `tests/triggers.test.ts`, `tests/core.test.ts`, `tests/event-kinds.test.ts`, `tests/regex-safety.test.ts` | OF-5, OF-6, OF-6a, OF-8, OF-9, OF-32, OF-39 |
| Ledger, closing, stop check, report | `tests/ledger.test.ts`, `tests/closing.test.ts`, `tests/core.test.ts`, `tests/evidence.test.ts`, `tests/delegation.test.ts`, `tests/unengaged-budget.test.ts`, `tests/ledger-persistence.test.ts`, `tests/ledger-restore.test.ts`, `tests/ledger-redaction.test.ts`, `tests/session-epoch.test.ts`, `tests/report.test.ts` | OF-7, OF-14, OF-15 to OF-20, OF-32 to OF-34, OF-37 |
| Injection and budget | `tests/inject.test.ts`, `tests/core.test.ts`, `tests/unengaged-budget.test.ts` | OF-10 to OF-13, OF-27, OF-33 |
| Trace, tools, metafactory, check CLI | `tests/trace-redaction.test.ts`, `tests/shell-trace.test.ts`, `tests/tool-registry.test.ts`, `tests/metafactory.test.ts`, `tests/metafactory-commands.test.ts`, `tests/check.test.ts`, `tests/cli.test.ts`, `tests/text.test.ts`, `tests/tokenize.test.ts`, `tests/terminal-escaping.test.ts` | OF-8, OF-16, OF-21 to OF-24, OF-37, OF-38 |
| Adapters, hosts, bins | `tests/adapter-v1.test.ts`, `tests/adapter-v2.test.ts`, `tests/claude-adapter.test.ts`, `tests/claude-events.test.ts`, `tests/claude-host.test.ts`, `tests/claude-trust-store.test.ts`, `tests/codex-adapter.test.ts`, `tests/codex-discovery.test.ts`, `tests/codex-hook.test.ts`, `tests/codex-logging.test.ts`, `tests/codex-mcp.test.ts`, `tests/codex-skills.test.ts`, `tests/codex-validate.test.ts`, `tests/host.test.ts`, `tests/host-cli.test.ts`, `tests/daemon-dedup.test.ts`, `tests/bin-aliases.test.ts`, `tests/bin-entrypoints.test.ts`, `tests/bin-mcp.test.ts` | OF-2, OF-4 to OF-6, OF-10 to OF-14, OF-17, OF-25, OF-26, OF-27, OF-29, OF-30, OF-37, OF-38 |
| Storage, shell, safety invariants | `tests/storage-contract.test.ts`, `tests/storage-security.test.ts`, `tests/spawn-invariant.test.ts`, `tests/shell-trace.test.ts`, `tests/invariants.test.ts`, `tests/harness-neutral.test.ts`, `tests/ledger-redaction.test.ts`, `tests/trace-redaction.test.ts`, `tests/terminal-escaping.test.ts` | OF-24, OF-25, OF-26, OF-27, OF-29, OF-35, OF-37 |
| Docs, package and metadata | `tests/docs.test.ts`, `tests/package-manifest.test.ts`, `tests/exports.test.ts`, `tests/versions.test.ts`, `tests/check.test.ts` | OF-3, OF-29, OF-38 |

Live acceptance (`docs/specsheet.md` §8, A-1 to A-18) and the OF-31 baseline live in `tests/live/*.mjs`. They are not
Vitest suites, require a running OpenCode desktop service and real model calls, and should only be run when a change
needs live verification.

## Adapter checklist

- Keep `src/core` harness-neutral: it must not import `@opencode/plugin`, `@opencode-ai/plugin` or host-specific
  modules. Adapters own every host hook, event name, tool name and request shape (OF-29; `tests/harness-neutral.test.ts`).
- Both OpenCode adapters stay in sync when core behavior changes: V2 registers through `ctx.*` hooks and skills, V1
  uses `chat.message`, `experimental.chat.system.transform`, tool hooks, `event` and in-memory storage. `src/index.ts`
  exports V2 `Plugin.define` and V1 `server()` from one entrypoint.
- Normalize and validate before core: each adapter maps host payloads to `Observed` and rejects malformed daemon
  requests (`src/adapters/host/validate.ts`, `src/adapters/codex/validate.ts`, `src/adapters/hostkit/observed.ts`).
  Adapter hooks catch errors, log, and fail open so a plugin bug does not break a turn.
- Subprocess hygiene: `src/core/shell/shell.ts` is the only core module that spawns; daemon re-exec goes through
  `src/adapters/hostkit/spawn.ts`. Both pass an allowlisted environment and drop credential-like variables (OF-26;
  `tests/spawn-invariant.test.ts`, `tests/shell-trace.test.ts`). Only `core/shell` builds Windows command lines.
- Claude hooks constraint: `src/adapters/claude/register.ts` must have no runtime imports and only web APIs, because
  Claude's hooks module has no Node APIs. `src/adapters/claude/events.generated.ts` must have type-only imports and is
  regenerated from `src/core/types.ts` with `node scripts/gen-claude-events.mjs`. `scripts/build-claude-plugin.mjs`
  (run by `npm run build`) fails when the generated file is stale, contains runtime imports, or misses an `Observed`
  kind/builder; it also fails if the built hooks module has a runtime import and it writes the generated `plugin/` tree.
  Never edit `plugin/` generated files by hand.
- Child sessions are never injected, triggered or engaged; delegated tool/shell/result evidence is mirrored to the root
  parent's evidence (OF-14; `tests/delegation.test.ts`).
- Trust and safety are not adapter-optional: repo factories stay untrusted until approval bound to project and content
  hash, no repository file can self-approve, `verify` closing steps close only on observed evidence, and factory bodies
  remain fenced (OF-25, OF-26, OF-27, OF-35).
- Add adapter tests using a fake context/transport rather than a real host, and update `codex/README.md` (or a host
  adapter README under `src/adapters/`) when installation or user-visible behavior changes.

## Verification commands

```bash
npm run typecheck         # tsc -p tsconfig.json --noEmit
npm run typecheck:tests   # tsc -p tsconfig.test.json --noEmit (includes tests and scripts)
npm run lint              # Biome check (biome.json)
npm test                  # Vitest: all tests/*.test.ts, 20s timeout
npm run test:coverage     # Vitest + v8 coverage for src/core with thresholds
npm run build             # tsc -> dist/ + Claude plugin generation and self-contained checks
npm run test:pack         # scripts/verify-package.mjs package verification (after build)
npm run check:factories   # node dist/cli.js check factories (after build)
npm run check:docs        # scripts/check-docs.mjs relative links, anchors and OF ids
npm run verify            # full gate: typecheck, typecheck:tests, lint, test, build, test:pack, check:factories, check:docs
```

Focused commands:

```bash
npx vitest run tests/triggers.test.ts
npx vitest run tests/core.test.ts -t "closing"
npx biome check --write tests/docs.test.ts scripts/check-docs.mjs
node scripts/gen-claude-events.mjs   # after changing Observed in src/core/types.ts
```

Do not run `npm run format` on unrelated files; format only the files you touched. Do not edit `dist/` or generated
`plugin/` files. `tests/live/*.mjs` are not part of `npm test`; run them only when the change needs live verification,
with `OPENFACTORIES_MODEL_PRIMARY` and `OPENFACTORIES_MODEL_SECONDARY` set to `provider/model` values and `OPENCODE_CLI`
overridden when needed.
