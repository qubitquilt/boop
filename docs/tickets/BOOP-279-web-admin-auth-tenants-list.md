# BOOP-279: web-admin — SSO login + tenants list

## Status

Landed with the phase-11 admin UI wave (`43d5da9`, PR #267); the wave's end-to-end checks are recorded in the README status bullet. Per-ticket exit-criterion verification: not recorded. The OIDC admin login this ticket shipped was superseded in code on 2026-10-09 by BOOP-337 (`7175bf6`).


## Goal

First reviewable surface on the admin UI: the SSO login flow
and the tenants list page. Validates the auth pipeline and the
data-fetch pattern end-to-end.

## Sub-tickets

- 279a: admin login. `GET /auth/admin/login` redirects to the
  configured IdP (OIDC). `/auth/admin/callback` exchanges the
  OIDC code for an ID token, looks up the user's
  `platform_admins` row, and issues a session JWT cookie
  (`boop_admin_session`, distinct from the tenant-side
  `boop_session` so the two UIs do not collide).
- 279b: typed fetcher in `packages/api-client/src/admin.ts`
  that carries the admin session cookie and returns parsed
  JSON. Wraps every admin API call from BOOP-275. Exports a
  `<AdminApiProvider>` context that the server components
  consume.
- 279c: `/tenants` page. Server component reads
  `GET /api/admin/tenants`. Renders a `<CostTable>` with
  columns per the screen inventory. Filters and bulk actions
  land in BOOP-287; this ticket ships the read path + the
  click-through to `/tenants/[id]`.
- 279d: `apps/web-admin/src/middleware.ts` — gate every path
  under `/tenants`, `/metrics`, `/audit`, `/billing`, and
  `/settings` on the `boop_admin_session` cookie. Redirect
  unauthenticated requests to `/login`.

## Files

- `apps/web-admin/src/app/login/page.tsx`
- `apps/web-admin/src/app/auth/callback/route.ts`
- `apps/web-admin/src/app/tenants/page.tsx`
- `apps/web-admin/src/middleware.ts` (session cookie gate)
- `packages/api-client/src/admin.ts` (new)

## Exit criterion

A platform admin clicks "sign in," completes SSO, and lands
on `/tenants` with the seeded homelab tenant visible.
Clicking the row navigates to `/tenants/[id]` (the detail
page stub from BOOP-277). A non-admin email hits the login
callback and sees a 403 page. An unauthenticated request to
`/tenants` redirects to `/login`.

## Depends on

- BOOP-275, BOOP-277, BOOP-278

## Stack slot

31.