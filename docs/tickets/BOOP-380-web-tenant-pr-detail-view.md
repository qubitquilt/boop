# BOOP-380: web-tenant — PR detail view

## Status

Landed with the PR entity wave (PR #380; `0d6ed53`). Exit-criterion verification: not recorded. e2e/30-tenant.spec.ts coverage landed with the wave (19 tests green against the mock receiver).


## Goal

A new `/t/[slug]/prs/[owner]/[repo]/[number]/` that is the
product's answer to *"what has Boop found on this PR?"* — without
opening GitHub.

## Background

Today a PR row links straight to `github.com`. The PRs feed
already receives `tracked_prs.state` (open / closed / merged) and
`last_review_run_id` and renders neither.

The PR is the top-level entity of the service, and the request is
that it be treated as one: runs, findings, and telemetry
consolidated across every run on the PR rather than presented per
run.

## Scope

1. **Route** `/t/[slug]/prs/[owner]/[repo]/[number]/`, a server
   component, **one fetch** of the BOOP-373 endpoint.
2. **Header:** title, state, author + association, draft flag,
   `+/-`, files changed, commits, review comments, labels,
   reviewers, head/base SHA. The link out to GitHub stays —
   this view replaces the *default* destination, not GitHub.
   Surface `github_fresh: false` when the facts came from cache.
3. **Runs table** for the PR: every run, newest first, linking to
   the run detail page.
4. **Findings table** driven by `pr_findings`: open and resolved,
   with severity and lens as tags/filters per BOOP-379. Resolved
   rows show what closed them and which run.
5. **Consolidated telemetry** across the PR's runs: total cost,
   total tokens, run count, success count, wall-clock span, plus
   the per-run breakdown.
6. **Repoint the links:** the PRs feed row and the run detail
   header link here instead of to `github.com`.

## Non-goals

- No per-finding comment threads in the UI. A finding links out to
  its GitHub comment via `posted_comment_id`, which is what the
  reviewer wants anyway — the discussion lives there.
- No PR-level settings or actions beyond BOOP-377's re-review
  button.
- No pagination inside the page. A PR's run count is bounded; if
  that changes, cursor the runs table rather than the endpoint.

## Acceptance

- `pnpm --filter @boop/web-tenant lint`, `typecheck`, and `test`
  green.
- The page renders from the aggregated endpoint with one fetch.
- A non-member gets the same 403 the shell already renders — the
  view inherits the middleware gate, it does not add one.
- A PR belonging to another tenant renders the receiver's 404
  shape, not an empty page.
- Playwright coverage in `e2e/30-tenant.spec.ts` for the header,
  the runs table, and the findings filter.

## Related

- BOOP-373 — the endpoint.
- BOOP-371 — `pr_findings` supplies the lifecycle states.
- BOOP-379 — tags, filters, and full width.