# BOOP-402: receiver — synchronize carve-out for the auto-fix push

## Goal

The wave's one webhook-contract change: a bot-authored auto-fix push submits
the re-review Job instead of the acked-ignore every other `synchronize`
gets.

## Background

`docs/webhook-contract.md` sends every `pull_request` action other than
`opened` (and the comment grammar) to an acked-ignore, because "a fresh
review on every push would race with the in-flight one." That rationale does
not apply to the fix push — the fix stage is the Job's tail, the review
already shipped, and the Lease serializes whatever follows. But the
carve-out must not loosen the rule for anyone else: two independent checks
gate it, and the runner's depth-of-one check (389/401) — not this handler —
is what stops review → fix → re-review → fix → … from spinning.

## Design

### The gate (in order)

On `pull_request` / `synchronize`, before the ignored-ack:

1. **Bot-authored:** `sender.login == botLogin` (the `BotLogin` config /
   `AppBotLogin` path already exists for the self-comment filter in
   `handler.go`), with the commit's committer identity as the fallback
   check — sender attribution for App-driven pushes must be verified against
   a real event before this ships.
2. **The trailer:** fetch the head commit with the installation token and
   match `Auto-fix: boop` in the message. A `pull_request` event carries the
   head SHA, not the full commit, so this is one API call — made only when
   check 1 passed.
3. Either check fails → today's acked-ignore, unchanged. A commit-fetch
   error is treated as not-matching: an unknown push never triggers (fail
   closed).

### Timing: the push arrives mid-Job

The fix stage is the Job's tail — after the push, the Job still owes the
fix-summary comment, cleanup and `done`. The Lease is therefore still held
when the webhook lands: `AcquireLease` polls inside the 8s webhook context
(`webhookTimeout`, `handler.go`), the deadline fires, the webhook surfaces
500, and GitHub's redelivery lands after the terminal-Job pass releases the
Lease — the same mechanism every concurrent PR in the repo already rides
(`lease.go` documents it). The exit criterion pins that the redelivery
submits exactly once: the new SHA gets its own `claimJobSlot`/dedupe slot,
and the delivery ring absorbs same-delivery replays.

### What the re-review looks like

A normal re-review: its own status thread (label `re-review #N+1`), full
pipeline, prior-findings classification comparing against
`PR_PREVIOUS_HEAD_SHA` — which resolves to the original review's sha because
401's fix summary carries no marker, so the delta is exactly the fix diff.
The status thread's "Triggered by" line renders the auto-fix attribution
(receiver-side copy; one string).

## Non-goals

- No general push-triggered reviews — author pushes stay ignored.
- No depth env var — the runner's head-commit trailer check is the loop
  bound; stamping depth on the Job would duplicate it.
- No GraphQL thread resolution (BOOP-376's territory).

## Acceptance

- Receiver tests (httptest + recording fakes, per repo convention):
  - bot + trailer synchronize → exactly one Job submitted;
  - author synchronize → acked-ignore;
  - bot push without the trailer → acked-ignore;
  - commit-fetch error → acked-ignore (fail closed);
  - redelivery of the same delivery → no second Job;
  - lease held on first delivery → 500, redelivery after release → one
    Job.
- `make -C apps/receiver test` and `make vet`.
- `docs/webhook-contract.md`'s synchronize row and `docs/product.md`'s
  Triggers section change in the same commit — the contract doc is the
  source of truth the handler must match.

## Effort

~200 lines including tests. Small handler, big contract: this is the wave's
most-reviewed diff.

## Related

- BOOP-401 — the marker this handler matches
- BOOP-216 — the Lease timing this handler rides
- BOOP-347 — the prior-findings machinery the re-review feeds
- BOOP-317 — should land before the dogfood; its bug otherwise skews every
  auto re-review's fix-credit
- BOOP-377 — re-review of an already-reviewed SHA (different problem, same
  neighborhood)
