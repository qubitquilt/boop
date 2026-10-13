# BOOP-287: web-admin — metrics + audit + billing + settings

## Status

Landed with the phase-11 admin UI wave (`43d5da9`, PR #267); the wave's end-to-end checks are recorded in the README status bullet. Per-ticket exit-criterion verification: not recorded.


## Goal

The remaining admin surfaces: platform metrics, audit log,
billing overview, and platform settings (admin management +
feature flags).

## Sub-tickets

- 287a: `/metrics`. KPI cards, time-series chart (runs/day
  by status), per-tenant leaderboard, error-budget panel,
  model-mix pie chart. Pulls from BOOP-275a/b/c.
- 287b: `/metrics/series` and `/metrics/errors`. Deep-dive
  charts with custom `<TimeRangePicker>`.
- 287c: `/audit`. Platform audit log table with filters and
  CSV export. Pulls from BOOP-275d.
- 287d: `/billing`. Per-tenant billing overview. Stub the
  Stripe integration (link to Stripe customer pages).
  Pulls from BOOP-275e.
- 287e: `/settings/admins`, `/settings/feature-flags`,
  `/settings/secret-rotation`. Manage platform admins,
  toggle feature flags per tenant, view platform secret
  rotation status. The feature-flags page reads from a new
  `feature_flags` table (added by this ticket) keyed
  `(tenant_id, flag_key)` with `enabled bool` +
  `rollout_pct int` + `updated_at`.

- 287f: persona preview pane (BOOP-291 forward reference).
  The `/settings/personas` admin page (or whatever path
  holds the persona CRUD UI) gets a "Preview" button that
  composes a fake walkthrough + diff and asks the LLM for a
  one-finding response under the proposed persona + addendum.
  Calls `POST /api/admin/personas/<id>/preview` (a new
  receiver endpoint added in BOOP-291). The response renders
  inline so the admin reads what the model would actually
  produce before saving the persona body edit.

## Files

- `apps/web-admin/src/app/metrics/page.tsx`
- `apps/web-admin/src/app/metrics/series/page.tsx`
- `apps/web-admin/src/app/metrics/errors/page.tsx`
- `apps/web-admin/src/app/audit/page.tsx`
- `apps/web-admin/src/app/billing/page.tsx`
- `apps/web-admin/src/app/settings/admins/page.tsx`
- `apps/web-admin/src/app/settings/feature-flags/page.tsx`
- `apps/web-admin/src/app/settings/secret-rotation/page.tsx`
- `apps/receiver/internal/store/migrations.go` (add the
  `feature_flags` table)

## Exit criterion

A platform admin opens each page; every page renders with
seeded data; the feature-flags toggle changes a tenant's
behavior on the next Job (the runner reads the resolved
flag set via an env var populated at submit time).

## Depends on

- BOOP-275, BOOP-279, BOOP-278

## Stack slot

39.