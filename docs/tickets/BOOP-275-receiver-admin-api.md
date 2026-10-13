# BOOP-275: receiver — admin metrics + audit + billing API endpoints

## Status

Landed on the `wave-1-api-completion` branch (`16b1e32`, PR #245). Exit-criterion verification: not recorded.


## Goal

Serve the platform-wide metrics, audit, and billing endpoints
that the admin UI calls. Read-only aggregations + a bulk
audit read + an admin-side tenant config override API.

## Sub-tickets

- 275a: `GET /api/admin/metrics` in
  `apps/receiver/internal/webhook/admin_metrics.go`. Returns
  the platform KPI block
  `{active_tenants, runs_today, success_rate, cost_today,
  mrr, error_budget_pct}`.
- 275b: `GET /api/admin/metrics/series?from=&to=&bucket=`
  returns a time series of
  `{ts, runs, cost, errors, byok_pct}`. Bucket: `hour`,
  `day`, `week`.
- 275c: `GET /api/admin/metrics/by-tenant?from=&to=&sort=`
  returns the per-tenant leaderboard. Sort by `runs`,
  `cost`, `errors`.
- 275d: `GET /api/admin/audit` in
  `apps/receiver/internal/webhook/admin_audit.go`. Filters:
  `actor`, `action`, `target_type`, `target_id`, `from`,
  `to`. Cursor-paginated, ordered by `created_at desc`.
- 275e: `GET /api/admin/billing` in
  `apps/receiver/internal/webhook/admin_billing.go`. Returns
  the per-tenant billing overview. Stub the Stripe shape for
  now; the real integration lands in a follow-up ticket.
- 275f: admin-side tenant config override API.
  - `GET /api/admin/tenants/<id>/config` — same shape as
    BOOP-273's tenant-side endpoint.
  - `PATCH /api/admin/tenants/<id>/config/<field>` —
    platform-side override with an `override_reason` audit
    field. Used by BOOP-286b's config tab.
- 275g: admin tenant management.
  - `GET /api/admin/tenants` — list with filter + cursor
    pagination.
  - `POST /api/admin/tenants/<id>/pause` and `/resume`.
  - `POST /api/admin/tenants/<id>/repos` — re-uses the
    `OnboardTenantRepo` path from BOOP-214b.
  All gated on `RequirePlatformAdmin` (BOOP-251d).

## Files

- `apps/receiver/internal/webhook/admin_metrics.go` (new)
- `apps/receiver/internal/webhook/admin_audit.go` (new)
- `apps/receiver/internal/webhook/admin_billing.go` (new)
- `apps/receiver/internal/webhook/admin_tenants.go` (new)
- `apps/receiver/internal/webhook/handler.go` (route
  registration under `/api/admin/*`)

## Exit criterion

A platform admin GETs each endpoint with valid filters; the
response matches the JSON shape in the OpenAPI spec
(BOOP-276). A non-admin GET gets 403. The audit endpoint
returns rows ordered by `created_at desc`. The admin tenant
config override PATCH writes an `audit_events` row tagged
`admin.config.<field>.override` distinct from
`config.<field>.update`.

## Depends on

- BOOP-251, BOOP-273 (for the override shape)

## Stack slot

27.