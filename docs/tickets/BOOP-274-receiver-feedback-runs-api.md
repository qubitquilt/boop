# BOOP-274: receiver — feedback + PRs + reports + audit API endpoints

## Status

Landed (`edb0f6a`; squashed to main as `f7c1888`, PR #233) with the feedback/PRs/reports/audit/KPI API wave. Exit-criterion verification: not recorded.


## Goal

Serve the run, feedback, on-demand-review, and reports
endpoints that the tenant UI calls. Reuses the existing
`/api/runs/:id` shape where it fits; adds the new feedback,
PRs, reports, and tenant-scoped audit paths.

## Sub-tickets

- 274a: tenant-scoped runs list.
  `GET /api/tenants/<id>/runs` — cursor-paginated list with
  the same shape as the legacy `GET /api/runs` but filtered
  to the tenant's repos. Filters: `repo`, `status`, `from`,
  `to`, `mine` (boolean, "PR author = current user"), and
  `triggered_by` (boolean, "PR triggered a review by current
  user"). Gate on `RequireTenantRole("member")`. The
  `mine`/`triggered_by` filters join against `tracked_prs`
  (BOOP-272).
- 274b: feedback endpoint. Register
  `POST /api/tenants/<id>/runs/<runID>/feedback` in
  `apps/receiver/internal/webhook/feedback.go`. Body:
  `{rating, category, comment, finding_pks}`. Gate on
  `RequireTenantRole("member")`. Validate `finding_pks`
  against the run's findings table; reject unknown ids with
  422. Rate-limit at 50 feedback events / hour / user.
- 274c: PRs endpoints in
  `apps/receiver/internal/webhook/prs.go`:
  - `GET /api/tenants/<id>/prs` — cursor-paginated list,
    delegates to `tracked_prs.go` (BOOP-272).
  - `POST /api/tenants/<id>/prs/<owner>/<repo>/<number>/review`
    — triggers a Job. Rate-limit per tenant at 10 on-demand
    reviews / hour to prevent abuse.
- 274d: artifacts listing. Register
  `GET /api/tenants/<id>/runs/<runID>/artifacts` and
  `GET /api/tenants/<id>/runs/<runID>/artifacts/<kind>/download`.
  The list delegates to the artifacts table (BOOP-221d). The
  download handler mints a presigned GET URL on demand with
  a 5-minute TTL.
- 274e: reports endpoints in
  `apps/receiver/internal/webhook/reports.go`:
  `GET /api/tenants/<id>/reports/<dimension>` where
  `<dimension>` is `by-model`, `by-lens`, `by-user`,
  `by-repo`. Each returns a JSON shape the dashboard renders
  directly. Add a `?from=&to=&bucket=` query for time
  filtering; default bucket is `day` over the last 30 days.
- 274f: tenant-scoped audit endpoint:
  `GET /api/tenants/<id>/audit`. Filters: `actor`,
  `action`, `target_type`, `target_id`, `from`, `to`.
  Cursor-paginated, ordered by `created_at desc`. Reads
  from the existing `audit_events` table
  (`apps/receiver/internal/store/audit.go`), scoped to
  rows where the actor or target belongs to `<id>`.
- 274g: tenant KPI block. `GET /api/tenants/<id>/kpis` returns
  the home-page summary
  `{reviews_today, daily_review_limit, success_rate,
  cost_this_month, monthly_budget_usd, active_members}`. Used
  by the tenant home page (BOOP-280c).
- 274h: `/api/me` extension. The session JWT already supplies
  the user's `tenants[]` claim; this ticket adds a
  `GET /api/me/tenants` that returns the lightweight list
  the TenantSwitcher (BOOP-280b) needs.

## Files

- `apps/receiver/internal/webhook/tenant_runs.go` (new)
- `apps/receiver/internal/webhook/feedback.go` (new)
- `apps/receiver/internal/webhook/prs.go` (new)
- `apps/receiver/internal/webhook/reports.go` (new)
- `apps/receiver/internal/webhook/tenant_audit.go` (new)
- `apps/receiver/internal/webhook/kpis.go` (new)
- `apps/receiver/internal/webhook/me.go` (new)
- `apps/receiver/internal/webhook/handler.go` (route
  registration)

## Exit criterion

A tenant member POSTs feedback on a run; the row lands; the
tenant admin sees it in the run detail. An on-demand review
POST creates a Job and updates
`tracked_prs.review_status`. The tenant runs list endpoint
honors the `mine` filter. Reports endpoints return the
documented JSON shape for the seeded homelab data. The
tenant KPI block returns the four summary numbers. The
tenant audit endpoint returns rows the user can filter and
export to CSV.

## Depends on

- BOOP-251, BOOP-271, BOOP-272, BOOP-221

## Stack slot

26.