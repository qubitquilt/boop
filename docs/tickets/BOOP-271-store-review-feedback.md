# BOOP-271: store — review_feedback schema

## Status

Landed (`f9651f5`) with the review-feedback wave. Exit-criterion verification: not recorded.


## Goal

Add the `review_feedback` table that captures the
"This was a poor review" signal from the UI. Each row is one
feedback event on one run, optionally linked to specific
findings.

## Sub-tickets

- 271a: add the migration. Columns:
  - `id uuid pk default gen_random_uuid()`.
  - `run_id text not null references runs(id)` — note:
    `runs.id` is the Job name (string), not a UUID; the
    existing `runs` table keys on the Job name.
  - `tenant_id text not null references tenants(id)` —
    denormalized from `runs` so the per-tenant queries do
    not join.
  - `submitted_by_user_id bigint not null` — GitHub user id.
  - `rating int not null` — 1 to 5.
  - `category text not null` — one of `wrong`, `noisy`,
    `missed`, `outdated`, `other`.
  - `comment text`.
  - `finding_pks int[]` — nullable; FK by index to
    `findings(pk)` when present (the existing findings table
    uses an int surrogate pk).
  - `created_at timestamptz not null default now()`.
  - Indexes on `(run_id)`, `(tenant_id, created_at desc)`,
    and `(submitted_by_user_id, created_at desc)`.
- 271b: helpers in
  `apps/receiver/internal/store/feedback.go`:
  - `RecordFeedback(ctx, f)`,
  - `ListFeedbackForRun(ctx, runID)`,
  - `ListFeedbackByUser(ctx, userID, cursor, limit)`,
  - `FeedbackRollupByLens(ctx, tenantID, since)` — count by
    lens + category over a time window; the dataset that
    drives lens tuning.

## Files

- `apps/receiver/internal/store/migrations.go`
- `apps/receiver/internal/store/feedback.go` (new)
- `apps/receiver/internal/store/feedback_test.go` (new)

## Exit criterion

A user POSTs feedback on a run; the row lands with the right
`finding_pks` linked. `ListFeedbackByUser(uid)` returns the
user's history newest-first. `FeedbackRollupByLens("acme",
30days)` returns `{lens, wrong_count, noisy_count,
missed_count}` rows.

## Depends on

- BOOP-210 (tenants table exists for the
  `submitted_by_user_id` -> `tenants` join path in
  `ListFeedbackByUser`). The feedback POST endpoint itself
  requires BOOP-250 + BOOP-251 (session JWT + RBAC); that
  coupling lives in BOOP-274b.

## Stack slot

23.