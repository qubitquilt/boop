# BOOP-384: web-admin — global runs list + run detail

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

The admin console can list tenants and show per-tenant runs, but
there is no cross-tenant run view and no run-detail screen: an
operator investigating a bad review must know the tenant up front.
This ticket adds a global **Runs** page over BOOP-383's endpoints —
every run from every tenant, drill-down to the full diagnostics the
store already keeps (stage waterfall, per-lens spend, artifacts,
re-run lineage).

## Scope

### 1. Nav + gate wiring (the three-file rule)

- `admin-shell.tsx` — `PRIMARY` entry `runs` → `/runs`
  (`:14-19`), `activeKeyFor` branch (`:37-49`), `NavIcon` case +
  union member (`:51-114`)
- `admin-topbar.tsx` — `pageMeta` entries for `/runs` and `/runs/[id]`
  (`:12-29`); note the fallback at `:31-37` already maps unknown
  `/tenants/*` paths, add the same for `/runs/*`
- `middleware.ts` — add `"/runs"` to `gatedPrefixes` (`:28`); keep
  the list in sync with the nav (the `/retrospectives` divergence at
  `:45` is a known wart, do not extend it)

### 2. `/runs` — global list

Server `page.tsx` (`force-dynamic`) fetching `adminRunsList` with
`limit=200`, client `RunsTable`:

- `@boop/ui` `DataTable` columns: tenant (link to
  `/tenants/{id}`), owner/repo + PR number (link to the GitHub PR),
  status (`RunStatusBadge`), duration (`duration_ms` formatted, or
  "running · Xm" from `started_at`), cost (`telemetry.cost_usd`),
  tokens in/out, model, failure class, started.
- Filters above the table: status pills, TimeRangePicker →
  `from`/`to`, free-text owner/repo, tenant picker (populated from
  `adminTenants()`). Filters ride the URL query string like
  `/audit` does (`audit/page.tsx:49-125`) so a filtered view is
  shareable.
- `running` rows sort to the top by default regardless of sort
  direction? No — keep the sort honest (started DESC); running rows
  are visible via the status filter. Do not add magic.

### 3. `/runs/[id]` — run detail

Server wrapper fetching `adminRunGet`, client render. Sections:

- **Header**: status badge, PR link, tenant link, started/ended,
  duration, failure class + error string (rendered, not hidden —
  this page is for investigation), lineage chips (parent run /
  superseded-by links when set).
- **Stage waterfall**: one bar per `run_stages` row, left edge =
  `started_at`, width = `duration_ms`, on a common time axis. Stage
  `meta` rendered as expandable JSON (it is opaque by contract).
  Stages with no `ended_at` render as "open" — that plus
  `last_heartbeat_at` age is the stuck signal (BOOP-390 makes it
  live; static here).
- **Telemetry**: model/provider, tokens by kind (input / output /
  reasoning / cache read / cache write), cost, step count — plus the
  per-lens breakdown table from `lens_telemetry` (reuse
  `CostTable` + `fromReportByModel` mappers' shape, adapted).
- **Artifacts**: table of kind / filename / size / sha256 / uploaded
  state, with a download button per row hitting the presigned-GET
  path (BOOP-378 lands the by-id route; until then hide the button
  for kinds other than the tenant-surface whitelist).
- **Findings count + link**: if the run has findings, show the count
  and a link to the tenant's run view (`/tenants/{id}` runs tab)
  rather than duplicating the findings table here.

### 4. e2e

`e2e/mock-receiver.mjs` serves both routes with fixture data
(including one run with stages + lens rows + artifacts, one legacy
run with `tenant_id` absent). Playwright admin suite: filter → row →
detail → waterfall renders.

## Non-goals

- No live refresh (BOOP-390). This page is fetch-on-mount via the
  standard `useApiData` pattern.
- No logs, no stats, no rerun/cancel controls.
- No findings table on the admin side — the tenant run view owns it.

## Acceptance

- `/runs` renders runs from multiple tenants in one table; the
  tenant column links through; status filter narrows client-side or
  server-side (pick one and keep it — server-side via query string
  is the audit-page precedent).
- `/runs/[id]` renders the waterfall for a staged run and degrades
  cleanly for a legacy run with no stages/lens/artifacts (empty
  states, not errors).
- Direct navigation to `/runs` while signed out redirects to
  `/login?return=/runs`.
- `pnpm --filter @boop/web-admin lint` + test green; Playwright
  admin suite passes with the mock receiver.

## Effort

~600 lines: ~80 nav/gate, ~250 list, ~270 detail.

## Related

- BOOP-383 — the endpoints
- BOOP-390 — live refresh + logs on this page
- BOOP-393 / BOOP-394 — the controls that land on the detail page
- `apps/web-admin/src/app/tenants/[id]/runs-tab.tsx` — the per-tenant
  list this generalizes
