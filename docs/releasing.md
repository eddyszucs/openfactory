# Releasing Openfactories

Releases are published from `main` with a version tag. Do not publish from a branch or a dirty
working tree.

## Version bump

Update every manifest that carries the version together:

- `package.json` — `"version"` (for example `npm version 0.2.0 --no-git-tag-version` updates
  `package.json` and `package-lock.json`, including the root `packages[""]` entry).
- `package-lock.json` — if you edit `package.json` manually, run `npm install --package-lock-only`
  so both the top-level `"version"` and `packages[""].version` move with it.
- `plugin/.claude-plugin/plugin.json` — `"version"` must equal the `package.json` version. The
  source-level test `tests/package-manifest.test.ts` enforces this and the lockfile consistency.

Commit the version bump, merge it to `main`, then tag that commit:

```bash
git tag v0.2.0
git push origin v0.2.0
```

Tags use the format `vMAJOR.MINOR.PATCH`.

## Verification

Run the full gate from a clean install (`npm ci`):

```bash
npm run typecheck
npm run typecheck:tests
npm run lint
npm test
npm run build
npm run test:pack
npm run check:factories
npm run check:docs
```

`npm run verify` runs these in that order. `npm run test:pack` requires `npm run build` first: it
packs the repository into a temporary directory with `npm pack`, checks the tarball contents
(factories, fixtures, Codex config/hooks/prompts, Claude plugin assets, and the absence of `tests/`,
`notes/`, `.live/`, `AGENTS.md`, `node_modules/`, and `src/`), imports both `openfactories` and
`openfactories/core` from an isolated copy, and smoke-tests all six `bin` entries without leaving
daemons or temp artifacts behind.

## Publishing

The tag-triggered workflow in `.github/workflows/release.yml` runs verification and publishes from
the tagged commit:

```bash
npm publish --provenance --access public
```

The workflow requests `contents: read` and `id-token: write` permissions so npm can attach a
provenance attestation through OIDC. Configure this repository as a trusted publisher for the
`openfactories` package on npmjs.com before the first tag release; the workflow upgrades npm to a
version that supports trusted publishing. No local `npm publish` is needed.
