# BOOP-376: receiver — resolve findings on the GitHub review thread

## Status

Landed with the PR entity wave (PR #380; `89b7777`). Exit-criterion verification: not recorded. The live-PR smoke test its acceptance asks for is still outstanding.


## Goal

A finding BoopPr marks resolved shows as **Resolved** on the
customer's pull request, next to the native resolve control a
human reviewer uses.

## Background

**Permission is already there.** `docs/deployment.md` (GitHub App
setup) lists `Pull requests: read & write` — "post comments, post
review comments, react". No permission grant change, no App
update, no reinstall.

**The repo setting concern is smaller than it looked.** I
originally flagged that thread resolution needs a repository
setting. It does not: that setting governs the PR *conversation*
tab. Inline **review** comments resolve through the API with
`pull_requests: write`. This still gets one live smoke test
against a real PR before the retry machinery is built on it.

**The real work is the join.** `findings.posted_comment_id` is a
REST *comment* id. `resolveReviewThread` takes a GraphQL *thread
node* id. Nothing currently maps one to the other, so the first
run cannot resolve anything.

**The receiver has no GraphQL code today.** This would be its
first. go-github v68 ships `client.GraphQL()` for raw queries;
build every URL through `Endpoints` as `endpoints_test.go`
requires, and do not inline a host.

## Scope

1. **`internal/github` — two GraphQL methods.**
   - `ListReviewThreads(ctx, owner, repo, number, cursor)` →
     each thread's `node_id` plus `comments[].databaseId`.
   - `ResolveReviewThread(ctx, threadNodeID)`.
2. **Populate `pr_findings.github_thread_node_id`.** After a run
   posts inline comments and its findings POST lands, issue
   **one** paginated GraphQL query for the run's threads and match
   `comments[].databaseId` against each `posted_comment_id`.
   Cache the `node_id`. One query per run, not one per finding.
3. **Resolve on transition.** When BOOP-374 marks a finding
   `resolved` and a cached `github_thread_node_id` exists, call
   `resolveReviewThread`, then stamp `github_resolved_at` and
   bump `resolve_attempts`.
4. **Failure must not fail the run.** Internal `state` is
   authoritative; the GitHub call is a best-effort side effect
   with bounded retry and backoff. A permanently failing thread is
   logged with its finding id and stays resolved internally. This
   matches the existing discipline — one failed thing does not
   erase or block the results around it, and `runs_post.go:302`
   handles FK violations on the runner POST path the same way.

## Non-goals

- **No unresolve path.** One ticket, one direction. If a finding
  re-opens we leave the thread resolved and log it; a human can
  unresolve in the UI.
- No reaction-based fallback. It was the option considered and
  declined in favour of real thread resolution; a reaction is not
  a resolution and would not collapse the thread.
- No batching into a GraphQL alias mutation. One mutation per
  transition, matching the one-finding-per-transition shape.

## Acceptance

- A finding resolved on run N+1 shows Resolved on the PR's Files
  Changed view.
- Two findings on the same file resolve to two distinct threads —
  proving the `databaseId` match is not collapsing them.
- A GraphQL failure leaves the run **succeeded** and the row
  internally resolved.
- A retry after failure succeeds without a double-resolve error.
- A live smoke test against a real PR is recorded in the PR
  description, per the commit message.

## Related

- BOOP-374 — the trigger; must land first.
- BOOP-371 — `github_thread_node_id`, `github_resolved_at`,
  `resolve_attempts`.
- BOOP-212 — the per-tenant App credentials the installation
  client uses.