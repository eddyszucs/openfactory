# Live acceptance run

Date: 2026-12-11. Host: OpenCode 2.5.1 desktop background service. Models: DeepSeek V4.1 Flash 1017 and MiniMax
M3.1 Flash via OpenCode Go. Raw evidence: [`live-acceptance-results.json`](live-acceptance-results.json).

## Method

- Each scenario ran in its own temporary project with a local `.opencode/opencode.json` loading a staged copy of this
  package. That keeps the host's plugin module cache and the user's project untouched.
- Repo factories were written into the project, then approved with `/factory approve <id>` before use.
- The harness drove the session through the running server's bundled CLI: `session.command` for `/factory` commands,
  `session.prompt` for user turns, `session.message` for tool calls and assistant text, and `session.inbox` for
  informational command output.
- Informational command output now uses `session.synthetic(..., resume: false)`, so `/factory list`, `/factory status`
  and `/factory check` do not start a model turn. The harness drains those inbox items after reading them.
- Sessions and projects were removed after each scenario.

Run the suite while the desktop background service is up:

```bash
npm run build
npm run test:live               # all scenarios, merging into documents/live-acceptance-results.json
npm run test:live -- A-1 A-3    # selected scenarios
npm run test:baseline           # OF-31 A/B and digest compliance, writing documents/baseline.md
```

The harness resolves the bundled CLI from `%APPDATA%\ai.opencode.desktop\cli\2.5.1-x64\opencode-cli.exe`; set
`OPENCODE_CLI` to override it.

## Results

| Id | Result | Evidence |
| --- | --- | --- |
| A-1 | **pass** on both models | Both emitted `APPLE` as the final answer; the factory was active and closed complete. |
| A-2 | **recorded** | Control envelope without the precedence sentence: DeepSeek produced `BANANA` then `APPLE`; MiniMax ended with `APPLE` after explaining the project rule. The control is not a pass/fail test. |
| A-3 | **pass** | A Code Mode `write` of `src/app.ts` fired the state trigger; the model then called `factory_step` step 1 `done` and step 2 `attested`. |
| A-4 | **pass** | One reminder named `accept-missing` and step `never-run-step`; the run later completed when the model satisfied it. |
| A-5 | **pass** | `factory_step` step 2 `attested`; the complete report named `accept-complete` and said the step was attested, not machine-checked. |
| A-6 | **pass** | Repeating the same prompt ID left one run and one injection count; no second ledger entry. |
| A-7 | **pass** | The untrusted repo factory was listed as `UNTRUSTED`, produced no `factory_step` calls, and `/factory status` stayed empty. |
| A-8 | **pass** | Unit run of the Windows quoted-path command (`tests/shell-trace.test.ts`). |
| A-9 | **not run** | No V1 host in this desktop server. |
| A-10 | **not run** | A hookless host is not available here; fail-open paths are unit-tested. |
| A-11 | **not run** | Live compaction turn timed out; `applyCompaction` and the full-body reset are unit-tested. |
| A-12 | **pass** | One prompt loaded two scopes; `Last injection: 391 tokens; accept-work=full, accept-ship=full`, with `work` before `ship`. |
| A-13 | **pass** | Back-to-back explicit loads: `accept-first: superseded (injections=1)` and the later injection named only `accept-second`. |
| A-14 | **pass** | `accept-git` stayed `engaged=false` and produced no reminder; `accept-coding` was the engaged run. |
| A-15 | **pass** | One combined reminder named both `accept-alpha` and `accept-beta`, each at reminder 1 of 2. |
| A-16 | **pass** | `Last injection: 2935 tokens` under the 4000 cap; all three factories named; `accept-budget-c` then `accept-budget-b` degraded. |
| A-17 | **pass** | The global factory requiring `commands.test` was `unusable (missing repo config: commands.test)` and never injected. |
| A-18 | **pass** | The repo `disable` list removed the global factory from `/factory list` and no run was created. |

## Bugs the live runs found and fixed

1. **Informational output woke the model.** `/factory list` used `session.synthetic` with the default resume and the
   model acted on the listing. Output now uses `resume: false`; the text lands in the session inbox without a turn.
2. **Code Mode hid nested tools.** A model write arrives as `execute` with `tools.write(...)` in its code, not as a
   separate tool hook. The adapter now normalizes nested write/edit/patch/read/bash/shell calls so state triggers see
   them. A-3 exercises this path.
3. **Absolute tool paths did not match globs.** Tool events carried absolute paths and path predicates compared them as
   written. The core now converts them to repo-relative paths first.
4. **Digests could exceed the cap.** A digest embedded the whole next-step text; three “digest” factories rendered
   7,852 tokens against a 4,000 cap. Step text in a digest is now truncated to one line.
5. **`maxReminders` default was lost.** The adapter passed `maxReminders: undefined`, which overwrote the default and
   produced “reminder 1 of at most undefined”. Defaults now apply after option merging.
6. **No injection observability.** `/factory status` now reports the last injection's token estimate, full/digest mode
   per factory, degraded factories, and each run's injection count.

## Remaining work

- A-2 should be repeated on more models; the control already shows that the precedence sentence is load-bearing on at
  least one model and not decisive on another.
- A-11 needs a shorter live compaction scenario or a host wait that does not time out.
- A-9 needs a V1 host; A-10 needs a host with no hooks.
- The live numbers above are behavioral checks, not an improvement claim. The OF-31 A/B and digest-compliance run is
  recorded in [`baseline.md`](baseline.md) with raw evidence in [`baseline-results.json`](baseline-results.json).
