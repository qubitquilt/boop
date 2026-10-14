# Plan: BOOP-36 — web-admin: SSO login + tenants list

Date: 2026-09-21 · Status: draft · Phase 11 · Ticket:
[BOOP-36](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/rdkmcrcg27jubj8sxy7r03o4)
(stack slot 31; depends on BOOP-32 (landed), BOOP-34,
BOOP-35). Wave plans: [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

First reviewable admin surface: the SSO login flow and the
tenants list. Validates the admin auth pipeline and the
data-fetch pattern end to end. Exit criterion: an admin
signs in through SSO, lands on `/tenants` with the seeded
homelab tenant visible, clicks through to `/tenants/[id]`;
a non-admin email gets a 403 page; unauthenticated
requests to gated paths redirect to `/login`.

## Current state

- The receiver has no admin auth: BOOP-24 built only the
  tenant OAuth flow (`/auth/tenant/{slug}/login` +
  callback, `boop_session` cookie). `/api/admin/*` gates on
  a `platform_admin` claim inside that same session JWT
  (BOOP-25), stamped from the
  `BOOP_PLATFORM_ADMIN_IDS` env list — there is no
  `platform_admins` table.
- The spec has no `/auth/admin/*` paths.
- web-admin exists as BOOP-34 shells: `middleware.ts`
  placeholder, `/tenants` placeholder page, no fetcher.
- `packages/api-client` has `client.ts` only; admin
  operations (metrics, series, by-tenant, audit, billing,
  tenants, config get/patch, pause, resume, repos) are
  spec-shaped but unwired.
- The homelab tenant seed exists (commit `50931dd`), so the
  exit criterion's seeded row is already there.

## Decisions

D1 — SSO is receiver-hosted OIDC, mirroring the BOOP-24
route pattern. New `internal/auth/admin.go`: `GET
/auth/admin/login` (redirect to the IdP with state + nonce
cookies), `GET /auth/admin/callback` (code exchange,
`go-oidc` ID-token verify, lookup by subject or verified
email in `platform_admins`, mint `boop_admin_session`, 302
to the admin UI origin). 403 page rendered receiver-side
for non-admins — the exit criterion's non-admin path never
touches Next. New env: `BOOP_ADMIN_OIDC_ISSUER`,
`BOOP_ADMIN_OIDC_CLIENT_ID`, `BOOP_ADMIN_OIDC_CLIENT_SECRET`,
`BOOP_ADMIN_UI_URL`. Go deps: `golang.org/x/oauth2`,
`github.com/coreos/go-oidc/v3`.

D2 — `platform_admins` table (store migration v16):
`oidc_sub` (PK), `email`, `display_name`, `added_at`,
`added_by`. Seeded from `BOOP_PLATFORM_ADMIN_IDS` owners at
migration time is NOT automatic — the operator seeds the
first admin row via a documented SQL step in
docs/operations.md (BOOP-25's env list stays the
mint-time stamp source until 287e manages the table).

D3 — `boop_admin_session` is a distinct cookie (24h HS256
JWT, `BOOP_ADMIN_SESSION_JWT_SECRET`, claims: `sub`,
`platform_admin: true`, `exp`, `jti`), distinct from the
tenant `boop_session` so the two UIs never collide.

D4 — Same-origin proxy. Both web apps rewrite `/api/*` and
`/auth/*` to the receiver (`BOOP_API_PROXY_URL` in
`next.config.mjs` rewrites). Cookies become same-origin,
middleware can verify, the fetcher uses relative URLs. Prod
keeps one origin behind Traefik. Local-dev caveat: the
receiver's Secure cookies need a `BOOP_COOKIE_SECURE=0`-style
dev flag (confirm the actual flag in `internal/auth` at
implementation) or run the pair behind a local TLS proxy.

D5 — `middleware.ts` (edge runtime) verifies
`boop_admin_session` with `jose` (HS256 + exp +
platform_admin claim), gates `/tenants`, `/metrics`,
`/audit`, `/billing`, `/settings`, redirects to
`/login?return=<path>`. New dep in both apps: `jose`.

D6 — Deviation from the ticket's file list: no
`src/app/auth/callback/route.ts` in web-admin — the
receiver owns the callback (D1). The Next `/login` page is
a button that hits the receiver's `/auth/admin/login`
through the proxy.

D7 — Deviation from 279c's `<CostTable>` wording: the
tenants list renders a new generic `<DataTable>` primitive
added to `packages/ui` in this ticket (sortable columns,
`toCsv` util export). `AdminTenantEntry` (id, display_name,
plan, paused, repo_count, created_at) is not cost-shaped;
`CostTable` stays for the billing surfaces (287d). Small,
flagged, additive.

D8 — `packages/api-client/src/admin.ts`: typed wrappers for
the nine admin operations (`listAdminTenants`,
`getAdminTenantConfig`, `patchAdminTenantConfigField`
(AdminOverrideRequest), `pauseTenant`, `resumeTenant`,
`onboardTenantRepo`, `getAdminMetrics`,
`getPlatformSeries`, `getPlatformByTenant`,
`listPlatformAudit`, `getPlatformBilling`) + an
`AdminApiProvider` server-context helper the pages consume.
Errors surface through the existing `BoopApiError`
(field+message).

## Work plan

1. Receiver: migration v16 (`platform_admins`), `internal/auth/admin.go`
   (login, callback, 403 page, mint + Set-Cookie), spec
   additions for `/auth/admin/login` + `/auth/admin/callback`
   (+ redocly lint clean), tests for both callbacks.
2. Spec + api-gen: regenerate both targets
   (`make api-drift` gates).
3. web-admin: proxy rewrites (D4), `/login` page,
   `middleware.ts` gate (D5), `admin.ts` fetcher +
   `AdminApiProvider` (D8).
4. `packages/ui`: `data-table/` + `csv.ts` (D7), stories.
5. `/tenants` page: server component, `listAdminTenants`,
   DataTable, row link to `/tenants/[id]` stub.
6. Verify (below), docs updates.

## Build order & commands

```
make -C apps/receiver test           # auth + migration tests
make -C apps/api lint                # redocly on the spec edit
make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-admin dev    # :3001
# manual: sign in via IdP → /tenants shows homelab tenant
# manual: non-admin email → receiver 403 page
# manual: curl :3001/tenants (no cookie) → 302 /login
```

## Exit criterion mapping

- Admin signs in, lands on `/tenants`, homelab tenant
  visible → receiver flow (D1) + tenants page (5) against
  the existing seed.
- Row click → `/tenants/[id]` → link in the DataTable row.
- Non-admin email → 403 → receiver callback page (D1).
- Unauthenticated `/tenants` → `/login` → middleware (D5).

## Doc & CI touchpoints

- docs/secrets.md: OIDC client secret + admin session
  secret wiring (OpenBao → ESO → env).
- docs/operations.md: seeding the first `platform_admins`
  row (D2).
- docs/development.md: the admin SSO local-dev paragraph
  (IdP placeholder or a test IdP note).
- docs/receiver.md: the new auth routes.
- tickets README: land BOOP-36.

## Risks / open questions

- OIDC issuer choice for the homelab (hosted IdP vs a
  self-hosted one) — decide at implementation; the flow is
  issuer-agnostic.
- The `platform_admin` claim mint (BOOP-25 env stamp) and
  the `platform_admins` table can disagree until 287e
  unifies them; this ticket documents the ordering (env is
  still authoritative for the claim stamp).
- Secure-cookie local dev (D4 caveat).

## Effort

1.5–2 days: receiver auth + migration 0.5d, spec + gen 2h,
fetcher + middleware 3h, DataTable + tenants page 0.5d,
verify + docs 0.5d.
