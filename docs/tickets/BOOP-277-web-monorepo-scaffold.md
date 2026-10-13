# BOOP-277: web — Next.js monorepo scaffold

## Status

Landed with the phase-10 scaffold (`164a283`, PR #265). Exit-criterion verification: not recorded.


## Goal

Stand up the two Next.js apps and the shared packages:
`apps/web-admin`, `apps/web-tenant`, `packages/ui`,
`packages/api-client`. Turborepo for task running and caching.
pnpm workspaces.

## Sub-tickets

- 277a: root `package.json` with workspaces,
  `pnpm-workspace.yaml`, `turbo.json`. TypeScript root config
  with project references. Prettier + ESLint configs.
- 277b: `apps/web-admin` with Next.js 14 App Router, no
  business logic yet. Routes: `/login`, `/tenants`,
  `/tenants/[id]`, `/metrics`, `/audit`, `/billing`,
  `/settings`. Layout shells. `middleware.ts` placeholder for
  the cookie gate (BOOP-279).
- 277c: `apps/web-tenant` with Next.js 14 App Router. Routes:
  `/login`, `/t/[slug]/home`, `/t/[slug]/runs`,
  `/t/[slug]/runs/[id]`, `/t/[slug]/prs`,
  `/t/[slug]/reports`, `/t/[slug]/billing`,
  `/t/[slug]/settings/*`. Layout shells.
- 277d: `packages/ui` with the shared primitives from the
  implementation plan. Stub components that compile and
  render a default story; deeper implementations land in
  BOOP-278.
- 277e: `packages/api-client` wired to the generated types
  from BOOP-276. Stub fetcher; the real fetcher lands in
  BOOP-279.

## Files

- `package.json`
- `pnpm-workspace.yaml`
- `turbo.json`
- `apps/web-admin/` (new)
- `apps/web-tenant/` (new)
- `packages/ui/` (new)
- `packages/api-client/` (new)
- `tsconfig.base.json`

## Exit criterion

`pnpm install` succeeds. `pnpm dev` starts both Next.js apps
on separate ports (web-admin:3001, web-tenant:3002).
`pnpm build` produces deployable bundles. The shared package
exports the stubbed primitives and types.

## Depends on

- BOOP-276

## Stack slot

29.