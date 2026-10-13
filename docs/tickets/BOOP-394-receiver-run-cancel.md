# BOOP-394: receiver + web-admin — cancel a running review

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded. Maintainer decisions settled (README): new `canceled` status, cap-exempt, platform-admin-only.


## Goal

There is no way to stop a review once submitted — not from any UI,
not from the API. A runaway run (huge repo, misbehaving expert,
retry storm) burns budget until the Job's 30-minute
`activeDeadlineSeconds` kills it, and the operator's only lever is
`kubectl delete job`. This ticket adds a deliberate cancel —
**flagged: product decision required before implementation**, per
the repo rule that a security- or behavior-posture change is settled
with the maintainer, not in the diff.

## The decisions (settle these first)

1. **A new run status `canceled`, or `failed` with a failure class?**
   The store has exactly four statuses (`runs.go:22-25`: pending /
   running / succeeded / failed) and no `canceled`. Options:
   - Add `canceled` to `RunStatus` + `RunStatusBadge` — cleanest
     signal, but touches every status switch (receiver
     `parseRunStage`, tracked-PR completion via the run anchor,
     billing/cap counters that count failures, web-tenant run
     lists). The BOOP-231 cap question is real: does a canceled run
     count against the daily cap? A tenant who cancels a runaway
     should not pay for it twice — recommend **canceled does not
     count against the cap** (mirrors the existing `refunds` table's
     intent, `migrations.go:916`).
   - Reuse `failed` + `failure_class = 'canceled'` — zero status
     plumbing, but it lies in every failure-rate metric forever.
   Recommendation: new status, cap-exempt.
2. **Refund of recorded spend?** The `refunds` table exists with
   `(run_id, lens, tokens)` (`stages.go:236`). Cancel-at-minute-25
   of a 30-minute budget: zero out, partial, or leave recorded?
   Recommendation: leave recorded (the spend happened), refund only
   via the existing manual flow. Revisit if operators actually
   cancel often.
3. **Who may cancel?** Platform admin only (this ticket), or tenant
   admins too (a tenant watching their own runaway)? Recommendation:
   platform admin now; tenant cancel is a separate ticket if asked
   for.

## Scope (once decided)

### 1. `POST /api/admin/runs/{id}/cancel`

- `RequireSession(RequirePlatformAdmin)` gate; body
  `{ confirm: true, reason }` (same discipline as rerun).
- Idempotent-ish semantics: only `pending`/`running` runs are
  cancelable — anything terminal → `409` with the current status.
- Mechanism: `BatchV1().Jobs(ns).Delete` (the Job name is the run
  id) with `PropagationPolicy: Background`, then the run row
  transitions via the **reconciler**, not by a direct write from
  the handler — the reconciler already owns terminal classification
  from pod state (`k8s_reconcile.go:190+`), and a direct write would
  race it. If a `canceled` status is chosen, the reconciler maps
  `Job deleted before completion` → `canceled` (a deleted Job's pod
  is gone, so the failure-class backfill must not label it a
  failure — guard that path).
- Audit row `run.cancel` with the admin sub + reason.
- A canceled-but-actually-finished race (Job completed between
  check and delete): delete of a completed Job is a no-op; the
  reconciler's terminal pass wins; the cancel audit row still
  records the attempt. Write this race down in the handler — it is
  the "what remains valid after the first failure" question the
  discipline doc requires.

### 2. web-admin control

Run detail: Cancel button (two-step confirm + reason), visible only
for `pending`/`running`; on success the page's live polling
(BOOP-390) shows the transition. On 409 (already terminal), refresh
instead of erroring — the race resolved favorably.

### 3. Spec + codegen + wrapper

`adminCancelRun` in `openapi.yaml` / `packages/api-client`, same
commit.

## Non-goals

- No pause/resume of a mid-run review (K8s Jobs do not pause; a
  cordon-style gate is a different mechanism).
- No tenant-facing cancel (decision 3).
- No change to `activeDeadlineSeconds`.

## Acceptance

- Cancel a running (fixture) Job → Job deleted, reconciler marks the
  run with the decided status/class, audit row present, cap counter
  behavior matches decision 1.
- Cancel on a terminal run → 409; non-admin → 403; missing
  confirm/reason → 400.
- A run completing concurrently with cancel ends terminal-correct,
  never stuck `running`.
- `make -C apps/receiver test && make vet` green (reconciler test
  for the deleted-Job path); api-drift green; Playwright confirm
  flow.

## Effort

~350 lines: ~150 receiver (route + reconciler mapping), ~110 UI,
~50 spec, ~40 tests.

## Related

- BOOP-393 — the confirm/reason + core-split pattern
- BOOP-390 — the live view that shows the transition
- BOOP-231 — the daily-cap counter whose treatment of `canceled`
  must be decided
- `k8s_reconcile.go` — the terminal-classification owner
