# Plan: BOOP-37 — web-tenant: GitHub OAuth + tenant home + runs list

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-37](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/mr123cabvezdpxz0a606al5t)
(stack slot 32; depends on BOOP-30/BOOP-31 (landed), BOOP-34,
BOOP-35). Wave plans: [279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

First reviewable tenant surface: GitHub OAuth entry, tenant
home with KPI cards, and the cursor-paginated runs list.
Exit criterion: a member signs in with GitHub, lands on
`/t/acme/home` with the seeded runs in the KPI cards; the
runs list paginates and the "mine" toggle filters; a user
in no tenant sees a "no tenants" message; unauthenticated
`/t/acme/runs` redirects to `/login?return=/t/acme/runs`.

## Current state

- The receiver already implements the whole tenant OAuth
  flow (BOOP-24): `/auth/tenant/{slug}/login` +
  `/auth/tenant/{slug}/callback`, CSRF nonce cookie,
  membership gate with a 403 "not a member" page, the
  `boop_session` cookie (24h HS256,
  `BOOP_SESSION_JWT_SECRET`), logout, refresh-on-use.
  **280a is receiver-complete — this ticket adds no
  receiver auth code.** The ticket's 280a bullets describe
  the landed flow; the plan treats them as a verification
  checklist.
- Spec paths for everything this ticket reads exist:
  `getMe`, `listMeTenants` (live memberships, BOOP-78),
  `getTenantSummary`, `getTenantConfig`, `getTenantKPIs`
  (TenantKpi), `listTenantRuns` (filters: owner, repo,
  status, mine, triggered_by, from, to, limit, cursor).
- web-tenant exists as BOOP-34 shells.
- Install handoff (BOOP-23): the receiver mints
  `X-Boop-Session-Setup` on installation events
  (`installation.go:317`). Verify at implementation how the
  installer's browser converts that into a `boop_session`
  cookie today (old dashboard route?) and keep that path
  working — it must land the browser on `/t/<slug>/home`
  authenticated.

## Decisions

D1 — Same-origin proxy (carries over from BOOP-36 D4):
`/api/*` and `/auth/*` rewrite to the receiver;
`middleware.ts` verifies the JWT locally.

D2 — `middleware.ts` (edge, `jose`): verify `boop_session`
signature + exp with the shared `BOOP_SESSION_JWT_SECRET`
env. Gate every `/t/*` path. Membership check for the
requested slug: fast path reads the claim's `tenants[]`
snapshot; when the slug is absent, fall back to a live
`listMeTenants` call (BOOP-78) before bouncing. Redirect
to `/login?return=<path>` per the exit criterion.

D3 — Deviation from 280b's `X-Tenant-Id` header: the spec
carries the tenant in every path (`/api/tenants/{id}/...`)
and the receiver derives scope from the path param. No
custom header. The fetcher takes `tenantId` per call; a
`TenantSwitcher` client context holds the active tenant and
supplies it.

D4 — `packages/api-client/src/tenant.ts`: typed wrappers
for `getMe`, `listMeTenants`, `getTenantSummary`,
`getTenantConfig`, `getTenantKPIs`, `listTenantRuns`, plus
the auth helpers (login redirect URL builder). Same
relative-URL + `BoopApiError` conventions as `admin.ts`.

D5 — Home page (`/t/[slug]/home`): three parallel server
fetches — `getTenantConfig` (persona display name +
signature for the header), `getTenantKPIs` (four
`<KpiCard>`s: reviews-today vs daily limit, success rate,
cost-this-month vs budget, active members), and
`listTenantRuns?limit=10` (recent activity, `<RunStatusBadge>`
per row, link to the run — the detail page is BOOP-38).

D6 — Runs page (`/t/[slug]/runs`): filter bar (repo text,
status select from the RunStatus enum, "mine" +
"triggered by me" toggles — all spec query params), cursor
pagination via a "load more" button using `next_cursor`.
Row: PR title, repo, status badge, model, cost, duration;
click-through to `/t/[slug]/runs/[id]` (placeholder until
BOOP-38).

D7 — "No tenants" state: after OAuth, `getMe` with an empty
live `tenants[]` renders the login page variant with the
message — the receiver's 403 page covers "not a member of
this tenant"; the empty-membership case is web-side.

## Work plan

1. web-tenant: proxy rewrites, `/login` page (GitHub
   button → receiver login URL for the slug, `return`
   param passthrough), `middleware.ts` (D2).
2. `tenant.ts` fetcher + `TenantSwitcher` context (D3/D4).
3. Home page (D5).
4. Runs page (D6) + load-more cursor handling.
5. Verify the install handoff path still lands
   authenticated (installation.go contract check).
6. Verify + docs.

## Build order & commands

```
pnpm --filter @boop/web-tenant dev    # :3002
# manual: sign in with GitHub → /t/<homelab-slug>/home
# manual: KPI cards show seeded runs; runs list paginates;
#         "mine" filters; no-cookie /t/x/runs → /login?return=...
pnpm typecheck && pnpm lint && pnpm test
```

## Exit criterion mapping

- Sign-in → home with seeded KPI cards → D5 against the
  homelab seed.
- Pagination + "mine" toggle → D6 against `listTenantRuns`
  params (spec-verified).
- No-tenant user → login page message → D7.
- Unauthenticated redirect with `return` → D2.

## Doc & CI touchpoints

- docs/development.md: tenant UI local dev (GitHub OAuth
  app for local, callback URL note).
- docs/receiver.md: unchanged (receiver already landed);
  cross-link the BOOP-24 section from the new web docs.
- tickets README: land BOOP-37.

## Risks / open questions

- The install-session handoff mechanism (header → cookie)
  lives receiver-side; confirm it survives the old
  dashboard until BOOP-45 removes it.
- The claim snapshot vs live-membership fallback (D2) adds
  one API call on the cold path; acceptable.
- The homelab tenant's slug must match what the seeded
  webhook paths use (commit `50931dd`); confirm in the
  local seed.

## Effort

1.5 days: middleware + login 0.5d, fetcher + switcher 3h,
home 0.5d, runs page 0.5d, verify + docs 0.5d.
