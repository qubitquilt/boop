# BOOP-231: receiver — tier enforcement (priority + daily cap)

## Goal

The receiver enforces the tenant's `daily_review_limit` before
submitting a Job. Over-cap webhooks get a `rate_limited` ack;
the PR author can re-trigger after midnight UTC.

The priority class itself is set on the Job at submit time
(BOOP-230); this ticket owns the cap.

## Sub-tickets

- 231a: add `CountTenantReviewsToday(ctx, tenantID)` to
  `apps/receiver/internal/store/tenants.go`. Counts review
  rows for the tenant where
  `created_at >= today_utc_midnight`. Index on
  `(tenant_id, created_at)` for cheap daily counts.
- 231b: in `apps/receiver/internal/webhook/handler.go`, after
  the tenant lookup (BOOP-212) but before `submitJob`, check
  the count against the tenant's `daily_review_limit`. If at
  cap:
  1. write a `rate_limited` ack to GitHub with a clear message
     that includes the next-reset timestamp,
  2. increment a `tenant_daily_limit_hits` counter for
     platform metrics (BOOP-275),
  3. return without submitting.
- 231c: surface the cap in the runner's
  `BOOP_DAILY_REVIEW_LIMIT` env var so the dashboard can show
  "5/5 reviews today" without a separate API call. Mirror it
  for the admin UI in BOOP-287.
- 231d: pause override. If `tenant.paused = true`, every
  webhook gets `rate_limited` regardless of count. Log a
  distinct reason code (`tenant_paused` vs `daily_cap`) so
  the dashboard surfaces the right message.

## Files

- `apps/receiver/internal/store/tenants.go` (count helper)
- `apps/receiver/internal/store/migrations.go` (add the
  `(tenant_id, created_at)` index on `runs`)
- `apps/receiver/internal/webhook/handler.go`
- `apps/receiver/internal/webhook/jobbuilder.go` (env var)

## Exit criterion

A Solo tenant (limit 5/day) submits 6 reviews. The 6th webhook
returns `rate_limited` with a clear "5/5 used, resets 00:00 UTC"
message. The first 5 produce Jobs. At midnight UTC, the counter
resets and the 7th review produces a Job. A paused tenant gets
`rate_limited` on every webhook with the `tenant_paused`
reason.

## Depends on

- BOOP-230

## Stack slot

16.