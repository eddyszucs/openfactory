---
description: Openfactories: load, inspect, pause, approve and mine factory playbooks
argument-hint: "<factory-id> | list | status | report | why | show | pause | resume | skip | off | approve | revoke | new | mine | export | forget | check"
---
Call the Openfactories `factory_command` tool with `args` set to:

$ARGUMENTS

If no arguments were given, call it with `args` set to `list`.

Then follow exactly what the tool result says:

- If the result is a prompt, treat it as the current instruction and continue the work it describes.
- If the result is command output, it was already shown to the user. Do not act on it, do not repeat it, and do not start a new task because of it.
- Never invent, guess or paraphrase a factory id or playbook. The factory file in the result is the only source of truth.
