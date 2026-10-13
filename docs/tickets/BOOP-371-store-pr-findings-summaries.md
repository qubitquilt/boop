# BOOP-371: store — `pr_findings` + `pr_summaries`

## Status

Landed with the PR entity wave (PR #380; `f36c5df`). Exit-criterion verification: not recorded.


## Goal

Two PR-scoped tables that are **not** cascaded from `runs`, so a
PR's finding lifecycle and its run summaries outlive the runs that
produced them.

## Background

Three separate gaps, all pointing at the same missing table.

**Findings are per-run and evaporate.** `findings` (v7) is
`run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE` with
`UNIQUE(run_id, id)`. The same logical finding re-reported in a
later run is a *different row* with a different `pk`. There is no
state column, so nothing records that a finding was addressed. And
because `run_id` cascades, `PruneRuns` deletes the whole history
after 365 days — a long-lived PR loses everything it ever found.

**The cross-run link that does exist breaks under retention.**
`prior_findings` (v23, BOOP-347) links across runs by
`finding_id`, deliberately not a FK, and says why at
`store/prior_findings.go:11-14`: *"the prior run may have been
pruned by the 365-day retention sweep, and a FK would turn that
into a write failure."* That reasoning is correct and it applies
here too.

**Past summaries never reach a production run.** The narrate
stage reads `<prMetaDir>/narrative.md` off the local filesystem
(`pr_narrative.ts:94-116`), and `ctx.prMetaDir` is unset in
production: `workflow.ts:262` says *"No-op when ctx.prMetaDir is
unset (production)"* and `pr_narrative.ts:32` says *"Local-flow
only"*. So the entire narrative reuse / amend loop runs on a
laptop and nowhere else.

## Scope

1. **Migration v29 — `pr_findings`.**
   - `(tenant_id, owner, repo, pr_number)` composite FK → `prs`.
   - `fingerprint text not null`, `lens`, `severity`, `path`,
     `line`, `headline`, `rationale`.
   - `state text not null check (state in
     ('open','resolved','not-verifiable')) default 'open'`.
   - `first_seen_run_id`, `first_seen_at`, `last_seen_run_id`,
     `last_seen_at`, `resolved_run_id`, `resolved_at`.
   - `github_thread_node_id text`, `github_resolved_at
     timestamptz`, `resolve_attempts int not null default 0`,
     `posted_comment_id bigint` — the GraphQL resolution
     bookkeeping (consumed by BOOP-376).
   - PK `(tenant_id, owner, repo, pr_number, fingerprint)`.
   - Index `(tenant_id, owner, repo, pr_number, state)` plus a
     partial index `where state = 'open'`.
   - **No FK on any `*_run_id` column**, for the retention reason
     quoted above.
2. **Migration v29 — `pr_summaries`.** PK `(run_id)`, composite
   FK → `prs`, `head_sha`, `verdict`, `classification`,
   `narrative text`, `lenses jsonb`, `findings_by_severity jsonb`,
   `files_touched jsonb`, `coverage_gaps jsonb`,
   `failed_experts jsonb`, `s3_key text`, `created_at`. No FK on
   `run_id`.
3. **Helpers:** `UpsertPRFinding`, `ListPRFindings` (filter by
   state), `ListOpenPRFindings`, `MarkPRFindingResolved`,
   `SetPRFindingThreadNode`, `UpsertPRSummary`, `LatestPRSummary`.
4. **Backfill as an operational subcommand, not in the
   migration.** `migrations.go` runs each block in its own
   transaction under `pg_advisory_xact_lock`
   (`migrations.go:1720-1760`); a bulk `INSERT ... SELECT
   DISTINCT` over an `runs` table of unknown size would hold row
   locks on the hot table for the duration and block every other
   migration. Same command shape as the existing smoke command
   (`main.go:1215-1265`). Seeds `pr_findings` from existing
   `findings` grouped by PR with `state = 'open'`.
5. **Repair pass in the existing retention tick.** `RunRetention`
   (`retention.go:92`) gains a step creating any missing `prs`
   row for a `(tenant_id, owner, repo, pr_number)` present in
   `runs`, logging the count. Same "a quiet tick is visible in the
   log" discipline as the existing prune count.

### Why the repair pass is load-bearing, not belt-and-braces

The FK in BOOP-372 is `MATCH SIMPLE`, the Postgres default: **if
any referencing column is NULL, the constraint is satisfied
without checking.** `runs.tenant_id` is NULL for legacy
single-tenant installs — `handler.go:1985-1990` says so outright
(*"Empty when the tenant cannot be resolved (legacy single-tenant
installs), preserving the pre-BOOP-231 row shape"*). So the FK
enforces modern rows and silently exempts the legacy tail, and
`VALIDATE CONSTRAINT` would **pass** on exactly those rows. The
repair pass is what actually covers them.

## Non-goals

- **No FK from `findings` to `prs`.** `findings` already reaches
  the PR through `run_id` → `runs` → `prs`. A third path to the
  same fact needs its own backfill on a table the runner posts in
  bulk batches. The PR-scoped link belongs on `pr_findings`.
- No fingerprint algorithm decision here. The fingerprint is a
  *candidate match key*; BOOP-374's classifier verdict is what
  moves state. A fingerprint miss leaves a finding open rather
  than closing the wrong one.

## Acceptance

- Store tests against real Postgres: create → list → resolve
  round trip.
- A `pr_findings` row survives `PruneRuns` deleting the run that
  created it.
- The backfill is idempotent — a second run creates nothing.
- The repair pass reports 0 on a consistent DB and the true count
  after a `prs` row is deliberately deleted.

## Related

- BOOP-347 — `prior_findings`, the derived signal this supersedes
  for tenant display.
- BOOP-370 — the `prs` table these FK against.
- BOOP-372 — the `runs` FK and `EnsurePR`.
- BOOP-374 — what moves `state`.
- BOOP-375 — what writes `pr_summaries`.