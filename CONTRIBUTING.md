# Contributing to Openfactories

Thanks for taking the time to improve Openfactories.

## Before you start

- Open an issue before a large behavior change, new trigger type, or storage/API change. Small fixes and test
  improvements can go straight to a pull request.
- Keep changes focused. One pull request should do one thing and include the tests that prove it.
- Be constructive and assume good faith in reviews.

## Branching and releases

`main` is the only long-lived branch.

- Create a short-lived branch for each change: `feat/...`, `fix/...`, `docs/...`, `chore/...`, or `test/...`.
- Open a pull request against `main`. Merge only after CI and review pass.
- Release tags use `vMAJOR.MINOR.PATCH` and are created from `main`.
- Commit messages should be concise and imperative. Conventional prefixes such as `feat:`, `fix:`, `docs:`, `test:`
  and `chore:` are welcome but not required.

## Development

Requirements: Node.js 22.19 or newer.

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run check:factories
```

Useful focused commands:

```bash
npx vitest run tests/triggers.test.ts
npx vitest run tests/core.test.ts -t "closing"
```

`tests/live/*.mjs` are not part of `npm test`. They require a running OpenCode desktop service, make real model calls,
and should only be run when the change needs live verification. Set `OPENFACTORIES_MODEL_PRIMARY` and
`OPENFACTORIES_MODEL_SECONDARY` to `provider/model` values first; override the desktop CLI with `OPENCODE_CLI` if needed.

The TypeScript build writes `dist/`. Do not edit `dist/` or commit it; it is generated. Keep `src/core` harness-neutral
and put host-specific code in `src/adapters`.

## Pull requests

- Include tests for behavior changes. A bug fix should have a test that fails before the fix.
- Update `README.md` when user-facing behavior, commands or configuration change.
- Keep generated files, local notes, private design docs, local factory libraries and agent configuration out of the
  commit. The repository intentionally ignores those paths.
- Describe the behavior change, the verification you ran, and any known limitation.

## Security and privacy

Never commit credentials, API keys, tokens, private keys, `.env` files, local factory libraries, or private design
notes. Do not paste secrets into issues or pull requests. If a secret is committed accidentally, rotate it immediately;
removing it from a later commit is not enough.

Report security vulnerabilities through GitHub's private vulnerability reporting for this repository rather than a
public issue.

## License

By contributing, you agree that your contribution is licensed under the MIT License in [`LICENSE`](LICENSE).
