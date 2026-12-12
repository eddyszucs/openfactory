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
      verify: { on: shell.result, command: "(?i)git diff", output: "(?i)(api[_-]?key|secret|password)\\s*[:=]", exit: 0, negate: true }
    - step: 6
      id: pushed-or-explained
      attest: true
---

## When this applies

Changes are ready to leave this machine, from the first git write to the pull request.

## Steps

1. Check the branch and the working tree. Never commit to the default branch.
2. Review the diff before staging it.
3. Stage only the intended files.
4. Write a commit message that says why the change exists.

## Closing steps

5. Check the diff for secrets and credentials.
6. Push the branch or explain why it stays local, and report the pull request URL when there is one.
