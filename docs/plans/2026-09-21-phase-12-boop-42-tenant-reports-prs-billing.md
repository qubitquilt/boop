# Plan: BOOP-42 — web-tenant: reports + PRs + billing

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-42](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/wgb44rqdes7hlg26klzpqp4o)
(stack slot 37; depends on BOOP-31 (landed), BOOP-37,
BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

The read-heavy tenant screens: the four-dimension report
charts, the PRs feed with the on-demand "Review now"
button, and the billing view. Exit criterion: a member
views the by-model report for 30 days with seeded data;
triggering an on-demand review creates a Job; the billing
page shows plan + usage.

## Current state

- `getTenantReport` is landed per dimension — spec enum:
  `by-model | by-skill | by-user | by-repo` (the ticket's
  "by-lens" is the pre-rename vocabulary; D1), with
  `from`/`to`/`bucket` params and oneOf response shapes
  (`ReportByModel` / `ReportBySkill` / `ReportByUser` /
  `ReportByRepo`).
- `listTenantPRs` is landed (filters: repo, status
  (`TrackedPRReviewStatus`: none, in_flight, reviewed,
  skipped, failed), mine, triggered_by, from, to, limit,
  cursor) and `triggerOnDemandReview` (`POST
  .../prs/{owner}/{repo}/{number}/review` →
  `OnDemandReviewResponse {run_id, status}`) is landed
  with the rate-limit-after-validation ordering (BOOP-31).
- Tenant billing: `getTenantSummary` (plan +
  `PlanLimits`) + `getTenantKPIs` (cost_this_month,
  monthly_budget_usd). No invoices endpoint — Stripe is a
  stub per BOOP-26.
- No chart primitives exist yet (BOOP-35 shipped the
  sparkline only).

## Decisions

D1 — Vocabulary: build against the spec's `by-skill`
naming; flag the ticket's "by-lens" wording in the landing
commit (same rename as BOOP-39 D1).

D2 — Chart primitives land in `packages/ui` in this
ticket, zero-dep SVG (extends the BOOP-35 posture):
`TimeSeriesChart` (runs/cost per bucket, line or area),
`BarSeriesChart` (dimension buckets), `DonutChart` (shares
— used by BOOP-44's model mix). Stories for each.
`TimeRangePicker` (278f) drives `from`/`to` + bucket
derivation (window ≤ 7d → hour, ≤ 90d → day, else week).

D3 — Reports page: four dimension cards, each a chart over
its spec shape via a per-dimension mapper (bucket arrays →
chart series + CSV via `toCsv`). The ticket's
`[dimension]` dynamic route becomes four fixed tabs —
cleaner routing, one page component per dimension is not
needed; keep `reports/page.tsx` with a dimension
switcher. Deviation from the ticket's file list, noted.

D4 — PRs page: feed rows (PR title, repo, author avatar,
`TrackedPRReviewStatus` badge — a small `<PrStatusBadge>`
addition to `packages/ui`, additive and separate from
`RunStatusBadge`), filters (repo, status, mine,
triggered-by), cursor pagination. "Review now" per row →
`triggerOnDemandReview` → success toast with the run_id
linking to the new run's detail page; 429 surfaces the
rate-limit message from the receiver's ack body.

D5 — Billing page: plan card (`getTenantSummary`: plan,
`PlanLimits` — priority class, storage, daily/monthly
limits), usage progress (TenantKpi cost vs budget),
review-usage bars (reviews_today vs daily limit),
invoices list = empty-state placeholder ("no invoices
yet" — Stripe stub), "Manage payment" link stubbed to
`#` with a TODO pointing at the BOOP-26 follow-up.

## Work plan

1. `packages/ui`: `TimeSeriesChart`, `BarSeriesChart`,
   `DonutChart`, `PrStatusBadge` + stories.
2. Reports page (D3) + per-dimension mappers.
3. PRs page (D4).
4. Billing page (D5).
5. Verify + docs.

## Build order & commands

```
pnpm --filter @boop/ui storybook     # new chart stories render
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-tenant dev
# manual: by-model 30d renders seeded buckets; CSV downloads
# manual: "Review now" on a seeded PR → Job created (cluster)
#         and the toast links to the run
# manual: billing shows plan + usage bars
```

## Exit criterion mapping

- 30-day by-model chart with seeded data → D3.
- On-demand review creates a Job → D4 against the landed
  trigger endpoint (verify the Job in the cluster).
- Billing plan + usage → D5 against summary + KPIs.

## Doc & CI touchpoints

- docs/product.md: reports/PRs/billing screen inventory
  (if the screens are inventoried there).
- tickets README: land BOOP-42 (with the lens→skill
  wording note).

## Risks / open questions

- Chart axes / bucket density for hour buckets over 7 days
  (168 points) — thin the series client-side or let the
  bucket param do it; keep the charts dumb.
- On-demand review on an already-in-flight PR: the
  receiver's dedupe answers already-queued states — the
  UI must render that response as a status, not an error.
- `DonutChart` is built here but consumed by BOOP-44 —
  acceptable forward investment, small.

## Effort

1.5–2 days: chart primitives 0.5d, reports 0.5d, PRs 0.5d,
billing 0.25d, verify + docs 0.25d.
