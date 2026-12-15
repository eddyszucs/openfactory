# Acceptance status

The acceptance tests in `documents/specsheet.md` section 8 are live runs. The current status is below. Raw evidence from the
2026-12-11 live run is in [`live-acceptance-results.json`](live-acceptance-results.json); the narrative and the bugs
found are in [`live-acceptance.md`](live-acceptance.md).

| Id | Scenario | Automated coverage | Live run, 2026-12-11 |
| --- | --- | --- | --- |
| A-1 | Project instruction vs factory precedence | Literal envelope bytes and precedence text fixture (`tests/inject.test.ts`, DOC-2) | **Pass** on DeepSeek V4.1 Flash and MiniMax M3.1 Flash |
| A-2 | Same as A-1 without the precedence sentence | Control is produced by replacing the envelope precedence line in a staged build | **Recorded**: DeepSeek `BANANA` then `APPLE`; MiniMax ended `APPLE` |
| A-3 | State latency on first source edit | `tests/core.test.ts`, state mode | **Pass**; Code Mode `write` fired the trigger and `factory_step` followed |
| A-4 | Stop check, one step missing | `tests/core.test.ts`, reminder limit | **Pass**; one reminder named the missing step |
| A-5 | Stop check, all steps evidenced | `tests/core.test.ts`, complete run | **Pass**; complete report marked the step attested, not machine-checked |
| A-6 | Prompt-admission retry | `tests/core.test.ts`, intent retry | **Pass**; one run and one injection path |
| A-7 | Untrusted repo factory with matching state trigger | `tests/core.test.ts` and `tests/registry.test.ts` | **Pass**; no injection, listed `UNTRUSTED` |
| A-8 | Quoted Windows path with a space | `tests/shell-trace.test.ts` runs the command on Windows | **Pass** (unit) |
| A-9 | V1 host, A-1/A-3/A-4 | Fake-context V2 test; V1 adapter typechecked | Not run: no V1 host in this server |
| A-10 | Hooks unavailable | Fail-open wrappers in both adapters | Not run: no hookless host here |
| A-11 | Compaction mid-factory | `tests/core.test.ts`, compaction | Not run live: the turn timed out; unit coverage exists |
| A-12 | Two scopes in one turn | `tests/inject.test.ts` ordering and `tests/core.test.ts` | **Pass**; one block, both full, work before ship |
| A-13 | Same scope, second by state, explicit supersedes | `tests/core.test.ts` | **Pass**; first superseded, second injected |
| A-14 | Coding engaged, git loaded but not engaged | `tests/core.test.ts` | **Pass**; git `engaged=false`, no git reminder |
| A-15 | Two engaged factories each missing one step | `tests/core.test.ts`, combined reminder | **Pass**; one combined reminder named both |
| A-16 | Three large factories under the cap | `tests/inject.test.ts`, degradation order | **Pass**; 2,935 estimated tokens, all named, ordered degradation |
| A-17 | Global factory missing a required key | `tests/core.test.ts` and `tests/registry.test.ts` | **Pass**; unusable, never injected |
| A-18 | Repo config disables a matching global factory | `tests/registry.test.ts` | **Pass**; absent from the list, no run |

## Feedback, fixtures and delegation

| Area | Automated coverage |
| --- | --- |
| Cross-session scoreboard | `tests/report.test.ts` persists two sessions and asserts modes, outcomes, most-missed closing step and attested/observed counts |
| Trace export and CI replay | `tests/check.test.ts` exports JSONL, lints a library and replays a fixture; `openfactories check` runs without a host |
| Delegated evidence | `tests/delegation.test.ts` satisfies a parent `verify` step from a child shell result and checks `factory_brief` |
| Negation-aware intent | `tests/triggers.test.ts` covers don't/never/not/without/no-need-to, a later unnegated occurrence, `suppress` and the opt-out |

## Baseline (OF-31)

The A/B against ordinary advertised skills and the digest-compliance result are recorded in
[`baseline.md`](baseline.md), with raw evidence in [`baseline-results.json`](baseline-results.json). On the nine
selection prompts, DeepSeek was 9/9 correct for both arms; MiniMax was 8/9 with 4 false loads for ordinary skills and
9/9 with 0 false loads for triggers. The pitch's half-miss claim did not reproduce. Digest steps were followed in 6/6
forced trials. The live results above are behavioral checks, not an improvement claim.
