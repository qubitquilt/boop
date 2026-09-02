# BOOP-231: receiver — tier enforcement (priority + daily cap) ✓ landed

## Status

Landed as `b46a4cf` (squashed into PR #231, BOOP-220..231).
Migration v10 adds the `tenant_id` column to `runs` with
the backfill + `idx_runs_tenant_created` index the ticket
described. The cap gate lives in
`apps/receiver/internal/webhook/handler.go:1745-1759`
(`tenantDailyCapReason`); the env vars
(`BOOP_DAILY_REVIEW_LIMIT`, `BOOP_DAILY_REVIEW_USED`) ship
on every Job via `jobbuilder.go:714-715`. No review
feedback landed in this batch.

## Goal

The receiver enforces the tenant's `daily_review_limit` before
submitting a Job. Over-cap webhooks get a `rate_limited` ack;
the PR author can re-trigger after midnight UTC.

The priority class itself is set on the Job at submit time
(BOOP-230); this ticket owns the cap.

## Sub-tickets

- 231a: migration to add `tenant_id TEXT` to `runs`,
  nullable, FK to `tenants(id)` ON DELETE CASCADE. Backfill
  existing rows by joining on `tenants.github_app_id =
  runs.installation_id`. Add `idx_runs_tenant_created` on
  `(tenant_id, created_at DESC)`.
- 231b: update `apps/receiver/internal/store/runs.go`'s
  INSERT to populate `tenant_id` from the resolved
  tenant slug (the receiver passes it through the same
  path that already resolves `installation_id` →
  `tenant_id` in BOOP-212's handler).
- 231c: add `CountTenantReviewsToday(ctx, tenantID)`
  to `apps/receiver/internal/store/tenants.go`. Counts
  review rows for the tenant where
  `created_at >= today_utc_midnight`. Uses
  `idx_runs_tenant_created` so the query is O(log n).
  Returns `(count int64, err error)`.
- 231d: in `apps/receiver/internal/webhook/handler.go`,
  after the tenant lookup (BOOP-212) but before
  `submitJob`, check the count against the tenant's
  `daily_review_limit`. If at cap:
  1. write a `rate_limited` ack to GitHub with a clear
     message that includes the next-reset timestamp (in
     UTC; `daily_review_limit` resets at `00:00:00 UTC`),
  2. increment a `tenant_daily_limit_hits` counter for
     platform metrics (BOOP-275),
  3. return without submitting.
- 231e: pause override. If `tenant.paused = true`,
  every webhook gets `rate_limited` regardless of count.
  Log a distinct reason code (`tenant_paused` vs
  `daily_cap`) so the dashboard surfaces the right
  message. The pause check short-circuits BEFORE the
  count query (saves a round-trip on a paused tenant).
- 231f: surface the cap and the live count in the runner's
  `BOOP_DAILY_REVIEW_LIMIT` and `BOOP_DAILY_REVIEW_USED`
  env vars so the dashboard can show "5/5 reviews today"
  without a separate API call. Mirror for the admin UI
  in BOOP-287.

## Files

- `apps/receiver/internal/store/migrations.go` (add the
  `tenant_id` column to `runs`, the backfill, the new
  index)
- `apps/receiver/internal/store/runs.go` (populate
  `tenant_id` on INSERT)
- `apps/receiver/internal/store/tenants.go` (count helper)
- `apps/receiver/internal/webhook/handler.go`
- `apps/receiver/internal/webhook/jobbuilder.go` (env
  vars)

## Exit criterion

A Solo tenant (limit 5/day) submits 6 reviews. The 6th
webhook returns `rate_limited` with a clear "5/5 used,
resets 00:00 UTC" message. The first 5 produce Jobs. At
midnight UTC, the counter resets and the 7th review
produces a Job. A paused tenant gets `rate_limited` on
every webhook with the `tenant_paused` reason (and the
count query is skipped, saving the round-trip).

## Depends on

- BOOP-230 (PriorityClass resource must exist before the
  Job template's `priorityClassName` reference resolves;
  otherwise the K8s API server rejects the Job with
  `InvalidPriorityClass`).
- BOOP-216 (the `tenants` table that the new `tenant_id`
  FK references; `daily_review_limit` and `paused` columns
  are populated by the BOOP-210 schema).

## Stack slot

16.

## Note

This ticket adds the `tenant_id` column to `runs` because
the daily-cap counter joins on tenant. Before BOOP-231 the
only link from a run back to a tenant is
`installation_id`, but `installation_id` is a GitHub
concept and a tenant can have multiple installs (homelab +
production) under one slug. The new column is the
tenant-scoped identifier; `installation_id` stays for
historical reasons and for joins to legacy GitHub data
(the installations table, the BOOP-210d backfill).

The count query uses `created_at` not `started_at` because
the cap fires before submitJob. A webhook that lands at
23:59 UTC and gets rate_limited counts toward tomorrow's
cap correctly (the row was never inserted). A webhook
that lands at 00:00:01 UTC counts toward the new day.
The UTC reset is what makes the cap "daily in operator
time," not "daily in PR author's local time."

The `daily_review_limit` column is already on the `tenants`
table (BOOP-210). The default is 0 (no cap); the homelab
tenant seed (BOOP-212e) sets it to 50 (matching the BOOP-260
Power Solo tier). Per-tenant limits are operator-tuned via
the admin API (BOOP-275).