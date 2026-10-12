# BOOP-370: store — promote `tracked_prs` to the PR entity

## Status

Landed with the PR entity wave (PR #380; `34e1368`). Exit-criterion verification: not recorded.


## Goal

Rename `tracked_prs` to `prs` and widen it with the GitHub PR
facts the detail view needs, so the PR is a first-class entity
rather than a webhook projection that happens to have a key.

## Background

`tracked_prs` (v14, BOOP-272) is already keyed `(tenant_id,
owner, repo, pr_number)` and is already the closest thing the
product has to a PR entity. Three facts make it the right thing to
promote rather than a new table:

- **It survives retention.** `PruneRuns` deletes only
  `DELETE FROM runs WHERE started_at < $1` (`retention.go:69`),
  default 365 days (`retention.go:22`). Everything else cascades
  off `runs`. `tracked_prs` has no FK from `runs`, so it outlives
  every run on the PR.
- **Nothing outside the receiver references it.** Not the CLI, not
  the admin surface, not the runner. The blast radius of widening
  it is contained to `internal/store` and `internal/webhook`.
- **It is not called "tracked" by anything.** The name undersells
  what every caller treats it as.

What it lacks is width. `tracked_prs` carries six GitHub facts
(title, state, head/base SHA, author login + user id), and
`github.PullRequest` (`internal/github/client.go:82-89`) returns
exactly those six fields. A PR header worth reading needs more.

## Scope

1. **Migration v28.** `ALTER TABLE tracked_prs RENAME TO prs` —
   a catalog-only operation in Postgres, no table rewrite, no
   lock beyond the catalog. Additive per the migration rules; the
   table name changes, no data moves.
2. **Rename the Go surface** to match: `TrackedPR` → `PR`,
   `TrackedPRState` → `PRState`, `TrackedPRReviewStatus` →
   `PRReviewStatus`, `UpsertTrackedPR` → `UpsertPR`,
   `GetTrackedPR` → `GetPR`, `ListTrackedPRs` → `ListPRs`,
   `tracked_prs.go` → `prs.go`. **Enum values do not change** —
   they are consumed by `types.gen.go` and the tenant UI, and a
   value rename would be an invisible API break.
3. **New columns:** `body text`, `draft boolean`,
   `mergeable text`, `mergeable_state text`, `additions int`,
   `deletions int`, `changed_files int`, `commits int`,
   `review_comments int`, `labels jsonb`,
   `requested_reviewers jsonb`, `author_association text`,
   `merged_at timestamptz`, `closed_at timestamptz`,
   `github_updated_at timestamptz`, `first_reviewed_at timestamptz`.

## Non-goals

- No change to `state` or `review_status` semantics. Those are
  BOOP-272's contract and the reconciler's terminal pass depends
  on them.
- No backfill of the new columns. They are NULL until a GitHub
  fetch populates them (BOOP-373).
- No FK from `runs` — that is BOOP-372, and it lands separately
  because it changes the webhook path.

## Acceptance

- `make -C apps/receiver test` green, including a store test
  against the migrated schema.
- A webhook upsert writes a `prs` row readable by the new helper
  names; no `tracked_prs` identifier remains in non-test Go.
- `store.TrackedPR` and friends are gone, so a stale caller is a
  compile error rather than a silent split-brain.
- The migration is forward-only. Rows are not lost by the rename;
  an older receiver binary against a renamed database will fail
  loudly, which is the intended deploy order.

## Related

- BOOP-272 — created the table.
- BOOP-371 — `pr_findings` / `pr_summaries` FK against it.
- BOOP-372 — links `runs` to it.
- BOOP-373 — populates the new columns.