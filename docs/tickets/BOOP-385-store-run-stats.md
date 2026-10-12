# BOOP-385: store + receiver — run_stats persistence (codegraph, repo size, diff shape)

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

The runner already computes everything an operator needs to judge a
run's analysis conditions — codegraph index shape
(`CodeGraphStatus`: `initialized`, `fileCount`, `nodeCount`,
`edgeCount`, `dbSizeBytes`, `walSizeBytes`; `CodeGraphIndexResult`:
`built`, `elapsedMs`, `error` — `codegraph.ts:101-144`), repo size,
and the diff it reviewed — and then **logs it and drops it**. Nothing
persists it, so no admin view can answer "was this review operating
on a 500-file repo with a fresh graph or a 20k-file repo with a
stale one?" This ticket gives those numbers a table and a
job-token-gated write path.

## Scope

### 1. Migration v28 (`internal/store/migrations.go`)

```sql
CREATE TABLE IF NOT EXISTS run_stats (
    run_id            TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    repo_size_bytes   BIGINT,
    file_count        BIGINT,
    diff_files        BIGINT,
    diff_insertions   BIGINT,
    diff_deletions    BIGINT,
    codegraph_initialized BOOLEAN NOT NULL DEFAULT FALSE,
    codegraph_files   BIGINT,
    codegraph_nodes   BIGINT,
    codegraph_edges   BIGINT,
    codegraph_db_bytes BIGINT,
    codegraph_index_ms BIGINT,
    codegraph_error   TEXT,
    recorded_at       TIMESTAMPTZ NOT NULL
);
```

Additive, `IF NOT EXISTS`, keyed one-to-one on the run. NULL = the
runner never reported it (every run before this ticket, and any run
whose stats POST failed). Never backfill — absence is information.

### 2. `POST /api/runs/{id}/stats` (`internal/webhook/runs_post.go`)

Same family as telemetry/stages/heartbeat: `checkJobToken` gate,
`MaxBytesReader` body cap, store error handling, writeJSON. Key
difference from the telemetry race: **no 202 retry contract needed**
— the run row exists before the Job is submitted (webhook
`UpsertRun`), unlike the fast-start race `runs_post.go:132` handles.
Upsert with `ON CONFLICT (run_id) DO UPDATE` (idempotent; a re-run
of the same job name re-records — mirror the `run_stages` conflict
pattern, `migrations.go:905-913`).

Validation: non-negative integers only, `codegraph_error` optional
text, unknown fields rejected (decode into a typed struct like
`telemetryRequest`, not a map).

### 3. Surface it

`AdminRunGet` (BOOP-383) joins `run_stats` onto the detail response
as a nullable `stats` object. `openapi.yaml` gets the
`RunStats` component schema in the same commit + `make api-gen` both
targets.

### 4. Aggregation hook

`internal/store/admin.go`: a `StatsRollups` helper —
codegraph-initialized rate, median `codegraph_index_ms`, median repo
size over a window — for BOOP-391's system page to consume. Keep it
one query, no per-tenant loop.

## Non-goals

- No tenant-facing surface (tenant run detail can read it later; the
  admin wave owns the first consumer).
- No WAL-size column beyond what the runner sends; the runner decides
  what is worth reporting (BOOP-386).
- No historical backfill, no periodic re-measurement.

## Acceptance

- `POST /api/runs/{id}/stats` without a valid job token → 401; with
  one, for an unknown run → the same not-yet-persisted behavior as
  telemetry (run rows pre-exist, so expect 404, not 202).
- Double POST is idempotent (same row updated, `recorded_at` moves).
- Negative values → 400 with field + reason.
- Migration applies forward on the migrated schema and on a fresh
  database; `make -C apps/receiver test` (real-Postgres store tests)
  green; api-drift green.

## Effort

~300 lines: ~60 migration, ~90 handler, ~60 store, ~40 spec, ~50
tests.

## Related

- BOOP-386 — the runner side that produces the numbers
- BOOP-383 — the detail endpoint that carries `stats`
- BOOP-391 — the system-health aggregation
- BOOP-324 — artifact diet; this is structured data in Postgres, not
  another artifact, deliberately
