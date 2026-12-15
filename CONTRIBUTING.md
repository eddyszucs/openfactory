# Contributing to Openfactories

Thanks for taking the time to improve Openfactories.

New to the codebase? Start with [`docs/contributing-map.md`](docs/contributing-map.md) for the repository layout,
runtime path, extension points, test map, adapter checklist and requirement ids.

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
npm run verify
```

`npm run verify` is the full gate and runs `typecheck`, `typecheck:tests`, `lint`, `test`, `build`, `test:pack`,
`check:factories` and `check:docs` in order. Run the individual commands while iterating:

| Command | What it runs |
| --- | --- |
| `npm run typecheck` | TypeScript check for `src/` |
| `npm run typecheck:tests` | TypeScript check including `tests/` and `scripts/` |
| `npm run lint` | Biome check using `biome.json` |
| `npm test` | Vitest suites (`tests/*.test.ts`, 20s timeout) |
| `npm run test:coverage` | Vitest with v8 coverage and thresholds for `src/core` |
| `npm run build` | `tsc` into `dist/` and the generated Claude plugin tree |
| `npm run test:pack` | Package verification script (run after `build`) |
| `npm run check:factories` | `openfactories check factories` (run after `build`) |
| `npm run check:docs` | Relative link, anchor and `OF-n` requirement-id checks over public docs |
| `npm run verify` | Full gate: typecheck, typecheck:tests, lint, test, build, test:pack, check:factories and check:docs |

Useful focused commands:

```bash
npx vitest run tests/triggers.test.ts
npx vitest run tests/core.test.ts -t "closing"
npx biome check --write tests/triggers.test.ts   # format only files you touched
```

Format touched files only; avoid running the repository-wide formatter over unrelated work. `tests/live/*.mjs` are not
part of `npm test`. They require a running OpenCode desktop service, make real model calls, and should only be run when
the change needs live verification. Set `OPENFACTORIES_MODEL_PRIMARY` and `OPENFACTORIES_MODEL_SECONDARY` to
`provider/model` values first; override the desktop CLI with `OPENCODE_CLI` if needed.

The TypeScript build writes `dist/`; `npm run build` also regenerates the Claude plugin tree under `plugin/`. Do not
edit `dist/` or generated `plugin/` files, and do not commit them. Keep `src/core` harness-neutral and put host-specific
code in `src/adapters`. See [`docs/contributing-map.md`](docs/contributing-map.md) for the adapter checklist, including
the generated Claude events and self-contained hooks constraint.

Release steps, version bumps, tagging and publishing are documented in [`docs/releasing.md`](docs/releasing.md).

## Pull requests

- Include tests for behavior changes. A bug fix should have a test that fails before the fix.
- Update `README.md` when user-facing behavior, commands or configuration change, and update the spec/architecture docs
  and `docs/contributing-map.md` when requirements or wiring change.
- Keep generated files, local notes, private design docs, local factory libraries and agent configuration out of the
  commit. The repository intentionally ignores those paths.
- Fill in the pull request template: describe the behavior change, the verification you ran, docs and test updates, and
  any known limitation.

## Security and privacy

See [`SECURITY.md`](SECURITY.md) for supported versions and the security scope. Never commit credentials, API keys,
tokens, private keys, `.env` files, local factory libraries, or private design notes. Do not paste secrets into issues
or pull requests. If a secret is committed accidentally, rotate it immediately; removing it from a later commit is not
enough.

Report security vulnerabilities through GitHub's private vulnerability reporting for this repository rather than a
public issue.

## License

By contributing, you agree that your contribution is licensed under the MIT License in [`LICENSE`](LICENSE).
