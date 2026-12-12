---
name: Factory authoring
description: Interview the user and write a new Openfactories playbook, then lint and register it.
metadata:
  opencode/autoinvoke: false
  openfactories/scope: factory-authoring
  openfactories/stage: work
  openfactories/triggers:
    intent:
      - phrases: ["new factory", "create a factory", "write a factory", "add a factory"]
  openfactories/closing:
    - step: 10
      id: lint-and-dry-run
      attest: true
    - step: 11
      id: user-reviewed
      attest: true
---

## When this applies

The user wants a new repeatable playbook for this project or for all projects. The job is done when a valid
`<id>/SKILL.md` exists in the chosen library and `/factory check <id>` passes.

## Steps

1. Ask what repeatable job the factory is for. Keep it to one sentence.
2. Ask which scope it governs. Use lowercase kebab-case. Warn immediately if the scope already exists in either library.
3. Ask where it sits in the order of work: `work`, `verify`, `ship` or `review`.
4. Ask what should start it: phrases a user might type, and the first observable action (a tool, a path, or a shell
   command). Prefer a real observation over a wish.
5. Ask for the numbered steps in order. Prose only. The agent runs every command through its normal tools and
   permissions; the factory never contains commands for the plugin to execute.
6. Ask which closing steps must happen, and for each one either a machine check or `attest: true`. Prefer a check.
7. Ask what must never happen while the factory runs.
8. Ask which library to write to: the repo library (default) for a project-specific job, or the global library for a
   job that is common between projects. A global factory must declare the repo config keys it needs in `requires`.
9. Write the file with the normal write tool. Number the closing steps continuously after the last step. Keep the body
   under 1500 tokens, use no machine-specific absolute paths, and put no secrets in the file.

## Closing steps

10. Run `/factory check <id>` and fix every error it reports. Show the user which sample prompts would fire the factory.
11. Show the written file to the user and record their approval before it is committed.
