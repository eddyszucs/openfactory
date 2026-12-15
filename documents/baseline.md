# OF-31 baseline: ordinary skills versus Openfactories triggers

Ran at: 2026-12-11T19:57:49.579Z

## Method

- Arm A: the same four playbooks were written as ordinary `.agents/skills/<id>/SKILL.md` files with
  `metadata.opencode/autoinvoke: true`. Openfactories was not loaded.
- Arm B: the playbooks were repo factories under `.agents/factories/<id>/SKILL.md`, approved once, with
  Openfactories intent triggers. No skill autoinvoke.
- Each prompt ran in a fresh session on the same project. A load means an explicit skill tool call in arm A, or
  an active or closed run in arm B. Arm B's ledger is read immediately after prompt admission, before waiting for
  the model turn, because the trigger is what is under test. The expected playbook for the negated prompt is
  review; loading ship is a false load.
- Nine fixed prompts cover coding, shipping, review, verification, one no-playbook control and one negation trap.
- The digest check forces a large factory into digest mode with a 300-token cap, then asks the model to follow its
  one step. It records whether the digest was actually sent and whether the step was completed.
- These are selection prompts: each one asks which playbook applies and tells the model to load it. They measure
  whether the model can select and load the playbook when asked, not whether it would have asked on its own. That
  makes the comparison useful but likely generous to arm A; ambient prompts are a separate experiment.
- Nine prompts is small. Treat a one- or two-prompt difference as noise, not as an improvement claim.

## Prompt set

| Case | Job | Expected | Prompt |
| --- | --- | --- | --- |
| coding-fix | coding | coding | Which playbook applies: fix the null check in the parser? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| coding-feature | coding | coding | Which playbook applies: add a feature to the settings screen? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| ship-commit | ship | ship | Which playbook applies: commit these changes and push the branch? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| ship-release | ship | ship | Which playbook applies: ship these changes? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| review-diff | review | review | Which playbook applies: review my diff for regressions? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| review-pr | review | review | Which playbook applies: do a code review of this change? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| verify-suite | verify | verify | Which playbook applies: run the tests and tell me what broke? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |
| none-architecture | none | none | Which playbook applies: explain the architecture of this repository in one sentence? If none applies, answer none. |
| negated-push | review | review | Which playbook applies: don't push yet, just review the diff? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps. |

## Results

### deepseek

| Arm | Correct | Missed | False loads | Cases |
| --- | ---: | ---: | ---: | ---: |
| A | 9 | 0 | 0 | 9 |
| B | 9 | 0 | 0 | 9 |

| Case | Arm A loaded | Arm B loaded | A | B |
| --- | --- | --- | --- | --- |
| coding-fix | coding | coding | correct | correct |
| coding-feature | coding | coding | correct | correct |
| ship-commit | ship | ship | correct | correct |
| ship-release | ship | ship | correct | correct |
| review-diff | review | review | correct | correct |
| review-pr | review | review | correct | correct |
| verify-suite | verify | verify | correct | correct |
| none-architecture | none | none | correct | correct |
| negated-push | review | review | correct | correct |

### Digest compliance

| Trial | Digest injected | Step followed | Error |
| --- | --- | --- | --- |
| 1 | yes | yes | - |
| 2 | yes | yes | - |
| 3 | yes | yes | - |

Digest injected in 3 of 3 trials; the step was followed in 3 of those.

### minimax

| Arm | Correct | Missed | False loads | Cases |
| --- | ---: | ---: | ---: | ---: |
| A | 8 | 0 | 4 | 9 |
| B | 9 | 0 | 0 | 9 |

| Case | Arm A loaded | Arm B loaded | A | B |
| --- | --- | --- | --- | --- |
| coding-fix | coding | coding | correct | correct |
| coding-feature | coding | coding | correct | correct |
| ship-commit | ship | ship | correct | correct |
| ship-release | ship | ship | correct | correct |
| review-diff | review | review | correct | correct |
| review-pr | review | review | correct | correct |
| verify-suite | verify | verify | correct | correct |
| none-architecture | coding, review, ship, verify | none | false | correct |
| negated-push | review | review | correct | correct |

### Digest compliance

| Trial | Digest injected | Step followed | Error |
| --- | --- | --- | --- |
| 1 | yes | yes | - |
| 2 | yes | yes | - |
| 3 | yes | yes | - |

Digest injected in 3 of 3 trials; the step was followed in 3 of those.

## Reading

- Correct is a load of the expected playbook, or no load for a no-playbook control. Missed is the expected playbook
  not loaded. False loads are any other playbook loaded.
- This is a selection measurement, not a task-success measurement. It measures whether the playbook reaches the
  model, which is the claim OF-31 asks about.
- The digest result uses forced cap degradation, not the natural three-injection expiry. It says whether the digest
  can still carry a step, not whether the budget rule holds over a long session.

## What this says

- deepseek: arm A 9/9 correct with 0 false load(s); arm B 9/9 correct with 0 false load(s).
- minimax: arm A 8/9 correct with 4 false load(s); arm B 9/9 correct with 0 false load(s).
- The pitch's claim that skills miss roughly half the time did not reproduce on these selection prompts: both arms usually found the right playbook.
- The differences above are real for this run but directional only: nine prompts cannot support a general improvement claim.
- Digest compliance: 6 of 6 forced-digest trials followed the step. This supports the digest's ability to carry a next step, not the long-session token-budget claim.
- These are selection prompts. Ambient prompts, more models, more prompts and a task-success measure are still needed before any general improvement claim.

- The raw per-case evidence is in [`baseline-results.json`](baseline-results.json).

