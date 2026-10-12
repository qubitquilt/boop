# BOOP-374: runner + receiver — classification drives PR finding state

## Status

Landed with the PR entity wave (PR #380; `02b8394`). Exit-criterion verification: not recorded.


## Goal

Make the runner's prior-findings classification the thing that
moves `pr_findings.state`, so a finding's lifecycle is driven by
evidence rather than by a fingerprint match.

## Background

BOOP-317 lands the classifier fix: compare the ±5-line window
around the anchor at the previous head SHA against HEAD, and
credit a fix when the code at the anchor actually changed.

**Its residual imprecision is documented and accepted for a
retrospective signal, and is not acceptable here.**
`store/prior_findings.go:16-20` records it: *"the classifier is
mechanical and line-anchored. A line-anchored in-place fix falls
outside its ±5 window and is recorded as still-open even though
the author fixed it ... read `fixed` as a floor, not a count."*
BOOP-317 closes that specific gap, but the window-diff shape still
credits a nearby comment-only edit as a fix. That is fine when
the consumer is a retrospective rubric. It is **not** fine when
the consumer is an auto-resolution on a customer's pull request.

So the tenant-facing transition keeps a stricter bar than the
retrospective one.

Today the runner's input is *every finding ever posted on the
PR* — `findings.go:180` calls `PriorFindingsForPR`, which returns
`store.Finding` rows from all prior runs. It re-classifies the
whole history on every run.

## Scope

1. **State moves only on a `fixed` verdict.** On
   `POST /api/runs/{id}/prior_findings`:
   - `fixed` → `pr_findings.state = 'resolved'`, stamping
     `resolved_run_id` and `resolved_at`.
   - `still-open` → `state = 'open'` (the default; written for
     explicitness).
   - `not-verifiable` → **leave `state` unchanged.** An unknown
     verdict is not a resolution, and a bug in the classifier must
     not close a customer's finding.
2. **Runner input becomes the open set.** Fetch open
   `pr_findings` rows for the PR instead of every finding ever
   posted. As findings resolve, the set shrinks, so classification
   gets *cheaper* over a PR's life rather than more expensive.
3. **Idempotency.** Re-posting the same classification for the
   same run is a no-op, not a second transition.
4. Bump `resolve_attempts` on each transition attempt so BOOP-376
   can retry safely and an operator can see a stuck thread.

## Non-goals

- **No auto-resolve on a fingerprint match alone.** A matching
  fingerprint is a *candidate*; only the classifier verdict
  resolves. A fingerprint miss leaves a finding open, which is the
  safe direction to be wrong in.
- No fourth status bucket. BOOP-317 scope decision 3 stands:
  "changed at anchor" is the honest definition of fixed for a
  delta tracker, and the narrator's triage line and checklist row
  both render three.
- No change to the retrospective path, which keeps reading
  `prior_findings` exactly as BOOP-347 wrote it.

## Acceptance

- A `fixed` transition sets the row to `resolved` and stamps
  `resolved_run_id`.
- A `not-verifiable` transition leaves `state` untouched.
- Re-posting the identical classification changes nothing.
- The runner's classification input equals the open set, and is
  demonstrably smaller after a resolution than before it.
- `pnpm --filter boop-runner test` and `make -C apps/receiver test`
  green.

## Related

- **BOOP-317 — must land first.** Its Background section already
  carries the b96692f measurement (17 findings classified, 0
  credited, eight actually fixed).
- BOOP-347 — `prior_findings` stays as the retrospective signal.
- BOOP-371 — the `pr_findings` columns written here.
- BOOP-376 — what reacts to a resolution.