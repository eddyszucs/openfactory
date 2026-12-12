---
name: Factory mining
description: Turn a successful session trace into a draft factory, replay it against the trace, and wait for approval.
metadata:
  opencode/autoinvoke: false
  openfactories/scope: factory-mining
  openfactories/stage: work
  openfactories/triggers:
    intent:
      - phrases: ["mine a factory", "turn this into a factory", "factory from this session"]
  openfactories/closing:
    - step: 8
      id: replay-checked
      attest: true
    - step: 9
      id: user-approved
      attest: true
---

## When this applies

The session just did a repeatable job well enough to be worth repeating. The trace is the plugin's own event log, not
the compacted conversation. Nothing is written until the user approves.

## Steps

1. Read the trace in order. Identify the first event that made the job start, the actions that did the work, the checks
   that ended it, and the retries that should be collapsed.
2. Draft the trigger rules from that first event. Use an intent rule for something the user typed and a state rule for
   something the agent did. Do not trigger on what the job was about; trigger on what actually started it.
3. Draft the steps from the observed sequence. Remove digressions and retries. Keep the order.
4. Draft the closing steps from what was actually checked at the end. Each needs a verify predicate that matches
   evidence present in the trace, or `attest: true` where no machine check exists.
5. Choose a scope that does not duplicate the scope of a factory that was active during the trace. If it does, ask the
   user whether this is an alternative, and say so explicitly.
6. Show the draft as a diff and name the target library. Write nothing yet.
7. After approval, write the file and run `/factory check <id>`. The check replays the draft against this trace and
   reports any trigger or closing step the trace cannot satisfy.

## Closing steps

8. After approval, write the file and run `/factory check <id>`. The check replays the draft against this trace and
   reports any trigger or closing step the trace cannot satisfy.
9. Show the final file to the user and record their approval before it is committed.
