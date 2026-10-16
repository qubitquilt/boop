# @boop/ui

Shared React primitives and design tokens for the three Next.js
consoles (`@boop/web-admin`, `@boop/web-tenant`, `@boop/web-site`).

## What this package owns

- `src/tokens.css` — the design-token implementation. The contract is
  [docs/design/styleguide.md](../../docs/design/styleguide.md)
  (the dark + lavender system); this file is the code that follows it.
- `src/` primitives — the shared React components the consoles compose
  from. A component used by one console only does not belong here; it
  lives in that console.

## Consumers

Every `@boop/web-*` app imports both. A change here can break any of
the three surfaces without warning — the cross-surface contract runs
through the tokens and primitives.

## Validation

- Workspace-wide: `pnpm typecheck && pnpm lint` (from the repo root).
- The affected app builds: `pnpm --filter @boop/web-<app> build`.
- Visual regressions land in the Playwright e2e suite
  (`e2e/00-styling.spec.ts`, `10-responsive.spec.ts`) — the suite
  exists to catch exactly this package breaking a surface.

## Rules from the repo docs

- A change here is a cross-workspace contract: read
  [docs/agents/change-discipline.md](../../docs/agents/change-discipline.md)
  first (surface table + validation matrix).
- Design decisions settle with the maintainer before the code —
  `tokens.css` changes are user-visible on all three sites.
