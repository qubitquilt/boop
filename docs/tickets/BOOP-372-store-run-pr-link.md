# BOOP-372: store — link `runs` to the PR

## Status

Landed with the PR entity wave (PR #380; `1e41f0b`). Exit-criterion verification: not recorded.


## Goal

Every run points at a `prs` row, enforced by the database rather
than by convention.

## Background

`runs` already carries all four key columns — `tenant_id`,
`owner`, `repo`, `pr_number` — so the link needs **no new column**,
only a composite FK.

**There are three run-insert sites, not one.**

| Site | Path | Note |
|---|---|---|
| `handler.go:1992` | `UpsertRun` in `submitJobCore` | webhook + on-demand |
| `store/runs.go:308` | `CreateRerun` | its own `INSERT`; bypasses `claimJobSlot` by design |
| `main.go:1238` | smoke round-trip | `runID: "boop-smoke-boop-1-0000000"`, no PR row, no real tenant |

The smoke command is the canary: it upserts a run with
`TenantID: "smoke-tenant"` and no `prs` row, so it breaks under
the FK immediately. It is also the command that tells you whether
your data layer works at all, so it must be fixed in the same
commit.

**The failure mode is a lost review, not a degradation.**
`handler.go:1966-1983` documents why `UpsertRun` runs *before*
`createJob` — it fixes silently-lost telemetry, because otherwise
the runner can post cost data and exit before the parent row
lands. The same comment: *"If UpsertRun fails, we abort (caller
renders 500)."* An FK violation there is a 500 on the busiest path
in the product, which GitHub then retries.

## Scope

1. **`EnsurePR(ctx, tx, tenantID, owner, repo, prNumber)`** — upsert
   a minimal `prs` row (`state = 'open'`, no GitHub facts) when
   absent. Called **inside** `UpsertRun` and `CreateRerun`, in one
   transaction with the run insert, so no caller can get the order
   wrong and the FK is a backstop rather than a trap.
2. **Give `UpsertRun` a transaction.** It currently has none — a
   bare `ExecContext`. This is a change to the hot path and it is
   the point: the run row and its PR row commit or fail together.
3. **Migration v30:**
   - `idx_runs_pr on runs(tenant_id, owner, repo, pr_number, started_at desc)`
   - `ALTER TABLE runs ADD CONSTRAINT runs_pr_fkey FOREIGN KEY
     (tenant_id, owner, repo, pr_number) REFERENCES prs (...) NOT
     VALID;`
4. **Never `VALIDATE CONSTRAINT`.** An unvalidated FK still
   enforces every new insert and update, which is the entire
   requirement. Validation would only prove the *legacy* rows
   clean — which `MATCH SIMPLE` cannot do anyway, because
   `runs.tenant_id` is NULL for legacy installs
   (`handler.go:1985-1990`). Leaving it unvalidated avoids a long
   migration transaction, an operational prerequisite, and a
   deployment ordering the schema does not otherwise need.
5. The smoke command calls `EnsurePR` so it remains a valid
   round-trip.

## Non-goals

- No change to the `UpsertRun`-before-`createJob` ordering. It is
  deliberate and load-bearing.
- No retroactive validation.
- No change to the webhook path's `claimJobSlot` dedupe.

## Acceptance

- Store test: a webhook-shaped `UpsertRun` with no prior `prs`
  row creates one, and both commit together.
- A direct `INSERT INTO runs` for a missing PR fails with the FK
  violation error.
- `make -C apps/receiver test` green and the smoke command passes.
- Retention pruning a run leaves its `prs` row and its
  `pr_findings` rows intact.

## Related

- BOOP-370 — the `prs` table.
- BOOP-371 — `pr_findings` / `pr_summaries`, and the MATCH SIMPLE
  analysis that drives the "never validate" decision.
- BOOP-377 — re-review creates runs through `CreateRerun`.