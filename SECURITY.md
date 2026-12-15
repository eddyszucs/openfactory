# Security policy

## Supported versions

Openfactories is pre-1.0. Security fixes are made on the latest published release only.

| Version | Supported |
| --- | --- |
| 0.1.x | yes |
| older than 0.1 | no |

## Reporting a vulnerability

Report security vulnerabilities through GitHub's private vulnerability reporting for this repository rather than a
public issue. Do not open a public issue, discussion or pull request for a suspected vulnerability.

Include the affected version, a description of the impact, the smallest reproduction you can share, and any suggested
fix if you have one. Do not include credentials, API keys, tokens, private keys, local factory libraries or private
design notes in a report, issue or pull request. If a secret is committed accidentally, rotate it immediately; removing
it from a later commit is not enough.

## Scope

This policy covers the Openfactories package and its trust boundaries:

- the OpenCode V1/V2 plugin, the Claude Code adapter and host daemon, the Codex adapter, daemon and MCP server, and
  the host-free check CLI;
- factory parsing, lint, registry resolution, trust approvals, redaction and trace export;
- injection fencing and precedence text, and the rule that plugin-side code never executes a command taken from a
  factory file;
- local daemon HTTP endpoints, discovery files, bearer-token checks and request validation;
- storage, ledger persistence, generated skill files and child-session delegation handling.

Vulnerabilities in third-party hosts (OpenCode, Claude Code, Codex) or in factory content a user chose to approve are
outside this policy, but reports about bypassing the trust gate, fence, approval hash binding or secret redaction are in
scope.
