# BOOP-392: web-admin — system health page, real home, metrics deep-dives

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Finish the platform views BOOP-287 scaffolded. The home page is
still placeholders — four KpiCards hardcoded to `"—"` and cluster
bars saying "Wiring lands in BOOP-287" (`app/page.tsx:70-73`,
`:159`, `:171`) — and both metric deep-dive routes are empty shells
(`/metrics/series` renders a paragraph where a chart should be;
`series-explorer.tsx` is the **finished component, orphaned** — no
importer). This ticket builds the System page over BOOP-391 and
retires the placeholders.

## Scope

### 1. `/system` page

New nav entry (the three-file rule: `admin-shell.tsx` PRIMARY,
`activeKeyFor`, `NavIcon`; `admin-topbar.tsx` `pageMeta`;
`middleware.ts` gatedPrefixes) over `adminSystemHealth()`:

- **Now** row: pending/running KpiCards, runs/hour, oldest-pending
  age
- **Stuck runs panel**: one row per stuck run (tenant, PR, heartbeat
  age, stage) linking to `/runs/{id}` — this is the panel the
  QUB-109 heartbeat POSTs were built for
- **Performance**: duration p50/p95 (or "insufficient data"),
  success-rate BudgetBar, failure-class table (class → count →
  share)
- **Analysis conditions**: median repo size, codegraph rate, index
  ms — rendered only when the underlying counts are non-zero; a
  sparse `run_stats` world shows the panel greyed with a reason
- **Fleet table**: per-tenant 24h runs / failures / stuck, tenant
  column linking through

### 2. Home page becomes real

`app/page.tsx` replaces the hardcoded dashes with data already
fetched for `/system` + `/metrics`: runs today, success rate 30d,
spend today, active tenants — each KpiCard linking to its page.
Delete the "wiring lands in BOOP-287" strings. The
server-side composition follows `/metrics/page.tsx`'s
four-parallel-fetch pattern (`metrics/page.tsx:68-73`), including
its `.catch(() => null)` lesson — a failed section degrades, but
**log it** in dev (the model-mix silent catch, `:72`, hid a broken
panel once).

### 3. Metrics deep-dives

- `/metrics/series`: wire the orphaned `SeriesExplorer`
  (`metrics/series-explorer.tsx:20-37`) — TimeRangePicker +
  `useApiData('/api/admin/metrics/series?from=…&to=…&bucket=…')` +
  `SeriesChart`. It was built for exactly this route and never
  imported; wiring it is deletion of dead weight, not new UI.
- `/metrics/errors`: error counts from the same series endpoint
  (the `errors` overlay already flows through `SeriesChart`), plus
  the failure-class breakdown from BOOP-391 for the selected window.
- While in there: delete the local `BudgetBar` re-implementation in
  `metrics/page.tsx:24-58` in favor of `lib/charts.tsx:99`'s export
  (same thresholds, one copy).

## Non-goals

- No new endpoints (BOOP-391 owns the only new one).
- No alerting/notification — this page informs a human; paging is a
  different system.
- No chart-library adoption; the zero-dep primitives stand
  (BOOP-278 posture).

## Acceptance

- `/system` renders all five sections against the mock receiver;
  stuck runs link through; sparse run_stats greys the panel with a
  reason.
- Home page shows real numbers; grep for "lands in" returns nothing
  in `app/page.tsx`.
- `/metrics/series` renders a chart for a selected range;
  `/metrics/errors` renders the error overlay.
- Nav/gate/topbar all know `/system`; signed-out `/system`
  redirects to login.
- `pnpm --filter @boop/web-admin lint` + test green; Playwright
  admin suite extended for the three routes.

## Effort

~650 lines: ~300 system page, ~150 home, ~120 deep-dives, ~80
cleanup.

## Related

- BOOP-391 — the endpoint
- BOOP-287 — the placeholders this finishes
- BOOP-390 — the stuck-run badge that links here
- `metrics/series-explorer.tsx` — the orphaned component this
  finally mounts
