# @boop/api-client

Generated API types and typed fetchers for the receiver's `/api/*`
surface. Consumed by the Next.js consoles and the e2e fixtures.

## What this package owns

- `src/types.gen.ts` — **generated.** Regenerate; never hand-edit.
  Producer: `apps/api/openapi.yaml`, via `make -C apps/receiver api-gen`.
  The CI drift check is `make -C apps/receiver api-drift`.
- `src/` typed fetchers — hand-written wrappers over the generated types.

## Consumers

`@boop/web-admin`, `@boop/web-tenant`, and the e2e fixtures
(`e2e/mock-receiver.mjs` shapes its fixtures from these types — a
missing field in a fixture is the fixture's bug, not the client's).

## Validation

- Regenerate + workspace `pnpm typecheck` — a schema change that
  regenerates clean here and breaks nowhere is done.
- `make -C apps/receiver api-drift` before pushing any OpenAPI-touching
  change; CI enforces it.

## Rules from the repo docs

- The OpenAPI schema is a cross-surface contract —
  `apps/receiver/internal/api/types.gen.go` is the other generated
  side, and they regenerate together. See
  [docs/agents/change-discipline.md](../../docs/agents/change-discipline.md)
  (generated-files section + validation matrix).
- Never hand-edit `types.gen.ts`.
