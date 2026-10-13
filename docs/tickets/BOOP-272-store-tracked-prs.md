# BOOP-272: store — tracked_prs schema

## Status

Landed (`3b24061`) with the tracked-PRs wave. Exit-criterion verification: not recorded.


## Goal

Add the `tracked_prs` table that backs the tenant UI's "PRs"
feed (BOOP-285b) and the on-demand "Review now" button. One row
per PR that has been seen by the receiver (whether or not a
review was triggered), keyed by `(tenant_id, owner, repo,
pr_number)`.

## Sub-tickets

- 272a: add the migration. Columns:
  - `tenant_id text not null references tenants(id)`.
  - `owner text not null`, `repo text not null`,
    `pr_number int not null`.
  - Composite primary key `(tenant_id, owner, repo,
    pr_number)`.
  - `head_sha text`, `base_sha text`.
  - `author_login text`,
    `author_user_id bigint` — nullable; filled when known
    from the webhook payload.
  - `title text`.
  - `state text not null` — one of `open`, `closed`,
    `merged`.
  - `last_seen_at timestamptz not null default now()`.
  - `last_review_run_id text references runs(id)` —
    nullable until a review happens.
  - `review_status text not null default 'none'` — one of
    `none`, `in_flight`, `reviewed`, `skipped`, `failed`.
  - Index on `(tenant_id, last_seen_at desc)`.
- 272b: helpers in
  `apps/receiver/internal/store/tracked_prs.go`:
  - `UpsertTrackedPR(ctx, p)`,
  - `ListTrackedPRs(ctx, tenantID, filters, cursor, limit)`,
  - `MarkPRReviewStatus(ctx, tenantID, owner, repo,
    pr_number, status, runID)`,
  - `GetTrackedPR(ctx, tenantID, owner, repo, pr_number)`.
  Filters: `repo`, `author_user_id` ("mine"), `review_status`,
  `from`, `to`. Cursor is the `(last_seen_at, pr_number)`
  tuple, paginated `desc`.
- 272c: receiver hooks in
  `apps/receiver/internal/webhook/handler.go`. On every
  `pull_request` event (regardless of action), call
  `UpsertTrackedPR` with the webhook payload's PR data. On
  `submitJob`, call `MarkPRReviewStatus(..., "in_flight",
  jobName)`. On Job completion, the reconciler writes the
  final `review_status`.

## Files

- `apps/receiver/internal/store/migrations.go`
- `apps/receiver/internal/store/tracked_prs.go` (new)
- `apps/receiver/internal/store/tracked_prs_test.go` (new)
- `apps/receiver/internal/webhook/handler.go` (call the
  hooks)

## Exit criterion

A webhook for a new PR writes a `tracked_prs` row with
`review_status = 'none'`. The Job submission updates it to
`'in_flight'`. Job completion updates it to `'reviewed'` or
`'failed'`. `ListTrackedPRs("acme", "mine")` returns the
user's PRs newest-first via cursor pagination.

## Depends on

- BOOP-212 (tenant lookup on every PR webhook)

## Stack slot

24.