# BOOP-426: receiver — admin resume returns before provisioning (async pass)

> Numbered from BOOP-370 (2026-10-13, off the 371–374 collision; see the numbering note in README.md): the recovery
> wave's 370 had no file — only its Future-list line — and the
> number is taken by the landed PR-entity wave's BOOP-370.

## Goal

Admin resume must not return success while the provisioning it
triggered can silently fail. The async pass that provisions a
resumed tenant's PVCs and init Jobs needs an operator-visible
failure surface, so a resume that half-worked is a state someone
can see, not a tenant that looks fine and 503s on the first
review.

## Background

From the review of qubitquilt/boop#377 (observation O1): the
admin resume endpoint returns before provisioning completes, and
the provisioning pass has no failure surface — a failed PVC or
init Job after resume is invisible to the operator. The entry
lived only as a Future-list line in `docs/tickets/README.md`
until BOOP-411 drafted this file.

Context that shapes it:

- BOOP-286 landed the admin tenant detail (ten tabs) and the
  offboard path; resume is the activate-side sibling.
- BOOP-365 provisions de tenants on activation, not install:
  `resume` runs the `OnboardTenantRepo` loop (PVC + Lease +
  cloning init Job per repo). That loop is the async pass this
  ticket makes observable.
- The operations-visibility wave (383–395) landed the read
  surfaces an operator would look at: the admin runs list
  (383/384), system health (391/392), and the audit trail.

## Scope

1. Make the provisioning pass record per-repo outcomes — audit
   events at minimum (`provision.<step>.ok/.failed` with the
   repo and the error), matching the store's existing audit
   shape.
2. Surface the failing state where the operator already looks:
   the tenant detail page (BOOP-286) shows a provisioning
   problem indicator, and the system-health endpoint
   (BOOP-391) counts tenants in a failed-provisioning state.
3. Decide the resume semantics this implies — synchronous with
   a cap (current behavior, just observable) versus an
   explicit async job with reconciliation — and record it here.
4. `docs/receiver.md` gains the endpoint's actual contract
   (what resume returns, what happens on partial failure).

## Non-goals

- No change to onboarding itself (BOOP-214/365 own that path).
- No new run status; a failed provisioning pass is not a run.

## Acceptance

- A resume whose init Job fails (forced in a test) produces an
  audit row and a visible indicator on the admin surface; the
  operator does not need `kubectl` to learn it happened.
- `make -C apps/receiver test` covers the audit write and the
  health-endpoint count.

## Decision required first

Item 3 changes what resume returns to the caller (the shape of
an admin endpoint's response on partial failure) — settle the
sync-vs-async call with the maintainer before the diff. The
observability half (items 1, 2, 4) is not contested.

## Depends on

Nothing. The observability half can land before the decision.

## Related

- The README Future line this ticket was drafted from (review
  of #377 O1).
- BOOP-286 — the admin tenant surface that shows the state.
- BOOP-365 — the provisioning loop this ticket instruments.
- BOOP-391/392 — the health endpoint and page that count it.
