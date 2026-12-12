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
