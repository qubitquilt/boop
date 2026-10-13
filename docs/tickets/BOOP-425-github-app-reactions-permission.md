# BOOP-425: GitHub App — reactions permission missing; comment-trigger ack 403s

> Renumbered from BOOP-374 (2026-10-13, off the 371–374 collision; see the numbering note in README.md): the number collided with the landed PR-entity wave ticket of the same number. The PR-entity numbers win, per the repo renumbering precedent (`eda9332`).

## Goal

The 👀 reaction that acks a `@BoopPr review` comment must
actually land. Today every comment-triggered run logs a 403
and the user gets no acknowledgment that the bot saw their
request.

## Background

The receiver adds a 👀 reaction to the trigger comment after
the Job is created (`handler.go:1301`, `AddCommentReaction`,
best-effort). On both comment-triggered #377 runs of
2026-10-11 (14:37:25 and 14:48:01 UTC) the receiver logged:

```
WARN add reaction  err: POST
https://api.github.com/repos/qubitquilt/boop/comments/…/reactions:
403 Resource not accessible by integration
```

`Resource not accessible by integration` is the GitHub App
permissions error: the App's installation token lacks
`reactions: write`. The reaction is the comment trigger's
only synchronous ack — the status checklist is skipped in
reaction mode (no status comment on comment-triggered runs),
so until the review summary posts, the trigger author has
zero feedback that anything started.

Non-fatal by design (the run proceeds), which is why it
survived until now: the WARN is easy to miss and the UX
contract it silently kills is invisible in tests.

## Scope

1. Enable the Reactions permission (read & write) on the
   BoopPr GitHub App (console change — record the change in
   `docs/operations.md`; console settings are not
   recoverable from the repo).
2. Verify end to end: comment-trigger a review, confirm the
   👀 lands and no 403 WARN in the receiver log.
3. If the permission is deliberately withheld (product
   decision), gate the reaction attempt behind a receiver
   config flag instead — a permanent WARN on every
   comment-triggered run is not a configuration, it is a
   defect; settle the direction before either change.

## Non-goals

- No change to the reaction's role in the flow: it is an
  ack, never a trigger (the comment text is the trigger).
- No retry loop on the reaction; a missed ack is invisible
  next to a delivered review.

## Acceptance

- A comment-triggered review shows the 👀 reaction on the
  trigger comment.
- The receiver log has no `add reaction` WARN for it.
- `docs/operations.md` records the permission requirement
  (or the config flag, if that is the direction).

## Risk

Trivial — a console toggle plus a doc line. The only
judgment call is scope 3's fallback direction.

## Related

- The 2026-10-11 #377 incident family: BOOP-368, BOOP-369,
  BOOP-422, BOOP-423, BOOP-424.
