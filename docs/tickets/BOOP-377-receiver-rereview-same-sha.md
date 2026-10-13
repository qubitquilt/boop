# BOOP-377: receiver — re-review a SHA that was already reviewed

## Status

Landed with the PR entity wave (PR #380; `4d48882`). Exit-criterion verification: not recorded.


## Goal

Let a tenant deliberately re-review the same head SHA, without
weakening the webhook's delivery dedupe.

## Background

`TenantOnDemandReview` currently 409s on a duplicate head SHA
(`prs.go:359-369`): `checkJobSlot` returns `jobSlotSucceeded` for
a Job that already finished, and the handler renders
`{"status":"duplicate"}`. That is the webhook dedupe doing its
job — but it makes the button a no-op for exactly the case a user
cares about, which is *"I changed the config and want a fresh
review"*.

The machinery to override this already exists and is unused by
any web surface:

- `store.BuildRerunJobName(owner, repo, pr, sha, n)` (`rerun.go:79`)
  appends `-r{N}`, so concurrent re-runs coexist rather than
  colliding on the Job name.
- `store.CountRerunJobsForSHA + 1` computes the attempt number.
- `CreateRerun` sets `parent_run_id` / `superseded_by_id`.
- `POST /api/runs/{id}/rerun` exists but is gated on the legacy
  shared `RUNNER_TOKEN`, is **absent from `openapi.yaml`**, and its
  only client is the deprecated `boop runs rerun` CLI.

## Scope

1. **`TenantOnDemandReview`:** when `checkJobSlot` returns
   `jobSlotSucceeded` (but **not** `jobSlotActive`), mint
   `BuildRerunJobName(...)` at `CountRerunJobsForSHA + 1` and
   submit that Job. `jobSlotActive` still 409s — one run per SHA
   in flight is the invariant that keeps the lineage readable.
2. **Cost accounting is unchanged.** A re-review consumes the
   tenant's on-demand token (10/hr) and normal budget exactly like
   a first review.
3. **Audit** row `pr.review_now` carries `rerun: true` and the
   prior run id.
4. `openapi.yaml`: `OnDemandReviewResponse.status` gains `rerun`;
   regenerate and `api-drift`.

### Consequence to record, not to hide

The pipeline posts a review comment on **every** run. There is no
dedupe on the GitHub side. So repeated re-reviews stack review
comments on the customer's PR, and a re-review of an unchanged SHA
reposts the same findings. The maintainer chose this knowingly
over a confirmation dialog; write it into `docs/runner.md` so it
is a documented behaviour rather than a surprise.

## Non-goals

- **No change to the webhook dedupe.** An incoming
  `pull_request` event for an already-reviewed SHA still acks
  `duplicate` via `claimJobSlot`. This ticket is about the
  explicit user action only.
- No removal of the legacy `/api/runs/{id}/rerun` endpoints. That
  is a separate cleanup, and it is the last `RUNNER_TOKEN`
  consumer.
- No rate-limit exemption for re-reviews.

## Acceptance

- A second POST for a completed SHA returns 202 with the `-r1`
  job name, and the new run row carries `parent_run_id` set to
  the prior run.
- A POST while that run is Active returns 409.
- The hourly on-demand limit and the daily cap still apply to
  re-reviews.
- `make -C apps/receiver test` and `api-drift` green.

## Related

- BOOP-372 — `CreateRerun` now calls `EnsurePR`.
- BOOP-379 — the button's home, once the tenant UI lands.
- BOOP-241e — the `/webhook/legacy` cutover, which deletes the
  remaining `RUNNER_TOKEN` surface.