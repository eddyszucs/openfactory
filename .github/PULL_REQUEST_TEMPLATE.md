## Behavior change

<!-- What changed and why. Link the issue if one exists. -->

## Verification

<!-- Paste the commands you ran and their outcomes. -->

- [ ] `npm run typecheck`
- [ ] `npm run typecheck:tests`
- [ ] `npm run lint`
- [ ] `npm test` (or focused `npx vitest run tests/<file>.test.ts`)
- [ ] `npm run test:coverage` (when `src/core` coverage changed)
- [ ] `npm run build`
- [ ] `npm run test:pack`
- [ ] `npm run check:factories`
- [ ] `npm run check:docs`
- [ ] `npm run verify` (full gate)

## Tests

- [ ] Added or updated tests for the behavior change. A bug fix has a test that fails before the fix.

## Docs

- [ ] Updated `README.md` when user-facing behavior, commands or configuration change.
- [ ] Updated `docs/specsheet.md` and `docs/architecture.md` when requirements (`OF-n`) or wiring change.
- [ ] `npm run check:docs` passes.

## Known limitation

<!-- What is not covered, unverified or intentionally deferred. Write "None" if not applicable. -->

## Checklist

- [ ] One focused change in this pull request.
- [ ] No secrets, credentials, `.env` files, local notes, private design docs, local factory libraries or agent
      configuration committed.
- [ ] Generated files (`dist/`, built `plugin/` files) were not edited by hand.
