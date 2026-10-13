# BOOP-280: web-tenant — GitHub OAuth + tenant home + runs list

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

First reviewable surface on the tenant UI: the GitHub OAuth
flow, the tenant home, and the runs list. Validates the
tenant-side auth pipeline and the cursor-paginated runs query.

## Sub-tickets

- 280a: tenant login. `GET /auth/tenant/[slug]/login`
  redirects to GitHub's OAuth endpoint using the tenant's
  `client_id`. `/auth/tenant/[slug]/callback` exchanges the
  code, fetches the user profile, verifies
  `tenant_memberships`, and issues a session JWT scoped to
  the tenant (BOOP-250). Cookie name: `boop_session`.
- 280b: typed fetcher in `packages/api-client/src/tenant.ts`.
  Multi-tenant users get an `X-Tenant-Id` header on every
  request, picked up from a `TenantSwitcher` context (BOOP-
  274h's `/api/me/tenants`).
- 280c: `/t/[slug]/home` page. Server component reads
  `GET /api/tenants/<id>/config` (BOOP-273a) for the tenant
  persona display + `GET /api/tenants/<id>/kpis` (BOOP-274g)
  for the four-card summary + `GET /api/runs?limit=10`
  (existing) for the recent activity feed. Renders four
  `<KpiCard>`s (reviews-today, success-rate, cost-this-month,
  active-members).
- 280d: `/t/[slug]/runs` page. Cursor-paginated runs list
  with filters (repo, status, "mine", "triggered by me").
  Reads from `GET /api/tenants/<id>/runs` (BOOP-274a). The
  "mine" filter joins `tracked_prs` (BOOP-272).
- 280e: `apps/web-tenant/src/middleware.ts` — gate every path
  under `/t/<slug>` on the `boop_session` cookie + a
  membership check for the requested tenant. Redirect
  unauthenticated requests to `/login`.

## Files

- `apps/web-tenant/src/app/auth/[slug]/login/route.ts`
- `apps/web-tenant/src/app/auth/[slug]/callback/route.ts`
- `apps/web-tenant/src/app/t/[slug]/home/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/page.tsx`
- `apps/web-tenant/src/middleware.ts` (session cookie gate)
- `packages/api-client/src/tenant.ts` (new)

## Exit criterion

A tenant member clicks "sign in with GitHub," completes
OAuth, and lands on `/t/acme/home` with the KPI cards
showing the seeded runs. The runs list paginates correctly;
the "mine" toggle filters to the user's PRs. A user not in
any tenant sees the login page stay open with a "no tenants"
message. An unauthenticated request to `/t/acme/runs`
redirects to `/login?return=/t/acme/runs`.

## Depends on

- BOOP-273 (tenant config API for home page), BOOP-274
  (tenant-scoped runs list + KPI block), BOOP-277
  (monorepo scaffold), BOOP-278 (shared primitives)

## Stack slot

32.