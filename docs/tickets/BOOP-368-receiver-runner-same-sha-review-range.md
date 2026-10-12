# BOOP-368: receiver+runner — a same-SHA re-review must not review an empty range

## Goal

Make the delta anchor (`PR_PREVIOUS_HEAD_SHA`) safe on a
re-review of an unchanged head SHA, and make a degraded
summary unable to anchor the next review's delta. A re-run of
an unchanged commit must review the full `base...head` range;
a push after a degraded review must cover everything the
degraded run never actually reviewed.

## Background

The 2026-10-11 recovery of the qubitquilt/boop#377 review run
(hit all three failure modes in sequence; head SHA `d50aaf0`):

- **Run 1** (`89c73306`, 13:10:57–13:14:45 UTC): Job succeeded,
  expert dispatch failed — `api-surface: OpenRouter completion
  failed: TypeError: fetch failed`. The runner still posted a
  summary ("The multi-expert review could not run to
  completion... this is not an approval",
  `apps/runner/src/lib/experts.ts:1081`) carrying
  `<!-- boop-head-sha: d50aaf0 -->`.
- **Run 2** (`a8fbe9f1`, 13:29:34–13:30:50 UTC): same-SHA
  re-trigger (delete the Job → `@BoopPr review`). The receiver
  counted run 1's summary (`CountPriorReviews` →
  `review_number=2`, `previous_head_sha=d50aaf0`) and the
  runner built the range `d50aaf0...d50aaf0` — an empty diff.
  The summary posted "⚠️ Confidence: medium — no issues
  flagged. The diff is small and well-scoped": a false
  all-clear on a PR whose real content had never been
  reviewed.
- Recovery required deleting the stale summary comment too,
  so `CountPriorReviews` returned 0 and the range reset to
  `main...d50aaf0` (run 3, the real review).

Mechanism, two layers:

1. **Receiver.** `CountPriorReviews`
   (`apps/receiver/internal/github/client.go:236-271`) counts every summary
   matching `IsBoopReviewSummary` and takes
   `extractPriorReviewSHA` from the newest one. A degraded
   summary is still a summary, so it both increments `#N` and
   anchors `previous_head_sha`. Nothing checks that the
   anchored SHA differs from the incoming head, nor that the
   prior review completed.
2. **Runner.** `reviewRange`
   (`apps/runner/src/lib/security.ts:76-88`) trusts
   `previousHeadSha` whenever `reviewNumber > 1` — with
   previous == head the range is empty, and nothing
   downstream distinguishes "reviewed an empty delta" from
   "the diff is small". The narrator then writes prose over
   zero evidence.

The same trap bites the next push after a degraded review:
push commit B after a failed review of A and the range is
`A...B` — the `base...A` content the failed run never
reviewed stays unreviewed on every later push until the
marker is removed by hand. BOOP-305's expert-failure
fallbacks do not touch this: the summary posts either way.

## Scope

1. Receiver: when the newest summary's `boop-head-sha`
   equals the incoming PR head SHA, leave
   `previous_head_sha` empty so the runner falls back to the
   full `base...head` range. Keep counting the summary for
   the `#N` label — it is still a prior attempt.
2. Receiver: a degraded summary must not anchor the delta
   either. The runner stamps degraded summaries at post time
   (`<!-- boop-review-degraded: <reason> -->` alongside the
   existing head marker); `extractPriorReviewSHA` skips
   summaries carrying it. Fallback for summaries already on
   disk without the marker: skip the "could not run to
   completion" template text (`apps/runner/src/lib/experts.ts:1081`).
3. Runner (defense in depth): `reviewRange` falls back to
   `baseRef...prHeadSha` when `previousHeadSha` equals
   `prHeadSha`. Cheap, and it keeps any other future caller
   of the runner from re-introducing the empty range.
4. Docs in the same commit: `docs/runner.md:99` and
   `:239`, `docs/product.md:197` — the previous-head
   semantics gain the two skip rules.
5. Tests: a receiver handler test for the same-SHA comment
   trigger (`previous_head_sha=""`), one for the degraded
   marker, and `security.test.ts` cases for `previous==head`
   (the existing suite at `security.test.ts:117-126` is the
   sibling).

## Non-goals

- BOOP-377 (the deliberate re-review action in the tenant
  console) is a separate ticket — but it builds on this one:
  377's re-review of an already-reviewed SHA is the same
  previous==head shape and must produce a full-range review.
- No change to prior-findings seeding, which already skips
  rows at the current head SHA
  (`apps/runner/src/lib/prior_findings.ts:213-216`).
- No change to `CountPriorReviews`'s count semantics beyond
  the degraded-marker skip.

## Acceptance

- A same-SHA `@BoopPr review` after a successful review
  produces a full-range review (this is also BOOP-377's
  precondition).
- A push after a degraded review produces a range covering
  everything not yet reviewed, not just the new commit.
- A degraded summary on a *different* SHA still anchors the
  delta — only completeness disqualifies it.
- `make -C apps/receiver test` and `pnpm test` (runner)
  pass.

## Risk

Low. The range only widens — no consumer depends on the
narrower delta, and the widening restores what the
narrowing silently dropped. The cost is a longer review on
the runs that today are the cheapest (empty diffs).

## Related

- BOOP-377 — the tenant-console re-review action; depends on
  these anchor semantics.
- BOOP-305 — expert-failure fallbacks; the summary posts
  either way, which is what makes the degraded marker the
  receiver's only signal.
- BOOP-369 — the telemetry half of the same incident.
