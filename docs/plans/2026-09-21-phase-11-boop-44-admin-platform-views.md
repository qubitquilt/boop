# Plan: BOOP-44 — web-admin: metrics + audit + billing + settings

Date: 2026-09-21 · Status: draft · Phase 11 · Ticket:
[BOOP-44](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/futcgktjhxzu4b361fsdnwgm)
(stack slot 39; depends on BOOP-32 (landed), BOOP-36,
BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md).

## Goal (ticket, restated)

The remaining admin surfaces: platform metrics (KPI cards,
runs/day series, tenant leaderboard, error budget, model
mix), audit log, billing overview, and platform settings
(admin management, feature flags, secret-rotation status).
Exit criterion: every page renders with seeded data and
the feature-flags toggle changes a tenant's behavior on
the next Job (runner reads the resolved flag set from an
env var stamped at submit time).

## Current state

- Landed spec surface: `getAdminMetrics` (KpiBlock),
  `getPlatformSeries` (TimeSeriesResponse: ts, runs, cost,
  errors, byok_pct), `getPlatformByTenant` (leaderboard
  rows), `listPlatformAudit`, `getPlatformBilling`
  (BillingRow per tenant: plan, limits, spend, budget,
  stripe stubs).
- Gaps (receiver + spec + store, load-bearing for this
  ticket):
  - No `feature_flags` table or endpoints; the runner
    reads no flag env today.
  - No platform-admin management endpoints (the
    `platform_admins` table from BOOP-36 exists but is
    SQL-managed).
  - No model-mix aggregation endpoint (the series has
    byok_pct, not per-model counts).
  - No secret-rotation status surface.

## Decisions

D1 — Feature flags (the exit criterion's spine): store
migration adds `feature_flags` (`tenant_id`, `flag_key` PK;
`enabled` bool; `rollout_pct` int; `updated_at`). Endpoints:
`GET /api/admin/settings/flags` (all rows),
`PUT /api/admin/settings/flags/{tenantId}/{flagKey}`
(upsert + audit `flag.update`). At `submitJob`, the
receiver resolves the tenant's flags (enabled AND
rollout_pct ≥ bucketed user hash) into a
`BOOP_FEATURE_FLAGS_JSON` env var on the Job. The runner
reads it (a tiny `lib/flags.ts` accessor — read + zod-parse,
default empty). One seeded flag (`sample`) demonstrates
the toggle → next-Job behavior change.

D2 — Admin management: `GET/POST/DELETE
/api/admin/settings/admins` over the `platform_admins`
table (POST takes email + oidc_sub or triggers an IdP
lookup if available; keep it store-first). BOOP-25's env
stamp stays as a bootstrap override; the table becomes the
managed source, documented in secrets.md.

D3 — Model mix: `GET /api/admin/metrics/models?from&to`
→ top models by runs + cost (runs-table aggregation, same
pattern as the dimension reports). Feeds `DonutChart`
(BOOP-42).

D4 — Metrics page: KpiBlock → `<KpiCard>`s (six fields);
series → `TimeSeriesChart` (runs + cost, error overlay);
by-tenant → leaderboard table (SortableDataTable reuse);
error-budget panel renders `error_budget_pct` as a bar +
caption; model mix → `DonutChart` (D3).

D5 — Deep dives `/metrics/series` + `/metrics/errors`:
the same series endpoint with `<TimeRangePicker>`; errors
view slices the series' `errors` field (no new endpoint).

D6 — Audit page: platform audit table + filters (actor,
action, target) + CSV (`toCsv`). Uses the same table
component as BOOP-41's tenant audit.

D7 — Billing page: `BillingRow` table (plan, limits,
spend vs budget bars, stripe status columns, link-outs to
Stripe customer pages when the stub ids are non-empty).
This is where a cost-shaped table finally earns its keep —
but the columns are plan-shaped, so keep `<DataTable>` +
bars; `CostTable` remains for run-level cost data.

D8 — Secret-rotation status: read-only page listing the
platform secrets (GitHub App key, session JWT secret, KMS
envelope keys) with fingerprint + last-rotated stamp.
Source: a small `GET /api/admin/settings/secret-rotation`
that reports what the receiver knows from its env/KMS
metadata (no secret bytes). Placeholder rows documented in
secrets.md if a source is not introspectable.

D9 — Persona preview (287f) is OUT OF SCOPE here: it
depends on BOOP-48's personas table, which depends on
BOOP-47's Postgres. Record the forward reference; no stub
page.

## Work plan

1. Receiver: feature_flags migration + endpoints + submitJob
   stamping (D1), admins endpoints (D2), model-mix
   endpoint (D3), secret-rotation read endpoint (D8),
   spec additions, api-drift clean, tests (flag
   resolution bucketing, admin CRUD audit rows).
2. Runner: `lib/flags.ts` accessor + test.
3. Metrics page (D4) + deep dives (D5).
4. Audit page (D6).
5. Billing page (D7).
6. Settings pages: admins, feature-flags, secret-rotation.
7. Verify + docs.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm --filter boop-runner test
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-admin dev
# manual: every page renders with seeded data
# manual: toggle a flag → next Job's env carries the resolved set
#         (verify in the Job spec / runner log)
```

## Exit criterion mapping

- Pages render with seeded data → 3–6.
- Flag toggle changes next-Job behavior → D1's submitJob
  stamping + the runner accessor.

## Doc & CI touchpoints

- docs/receiver.md: flags + admins + model-mix +
  secret-rotation endpoints.
- docs/secrets.md: rotation-status surface + admin
  bootstrap ordering.
- docs/runner.md: `BOOP_FEATURE_FLAGS_JSON` contract.
- docs/operations.md: flag rollout semantics (rollout_pct
  bucketing).
- tickets README: land BOOP-44 — Phase 11 closes.

## Risks / open questions

- Flag resolution ordering at submit: resolve AFTER the
  cap check and BEFORE spec build, so a flag can influence
  the Job spec (keep the contract: flags affect runner
  behavior only, not receiver routing).
- `platform_admins` becoming the managed source vs the
  env stamp (D2) — document precedence explicitly to avoid
  two truths.
- Migration numbering coordination with BOOP-36 (v16) and
  BOOP-40 (`tenant_secrets`) — sequence v16/v17/v18 by
  landing order.
- Model mix over long windows is a heavier aggregate —
  cap the default window to 30d like the reports do.

## Effort

2.5–3 days: receiver flags/admins/models/rotation 1d,
runner accessor 0.25d, metrics + deep dives 0.5d, audit +
billing 0.5d, settings pages 0.5d, verify + docs 0.25d.
