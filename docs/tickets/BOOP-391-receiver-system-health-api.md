# BOOP-391: receiver — system health + performance endpoint

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

One endpoint that answers "is the review system healthy right now,
and how fast is it?" from data the store already holds. Today an
operator assembles this from `GET /api/admin/metrics` (30-day
aggregates), the reconciler's log lines, and `kubectl get jobs`.
The pieces — `ListStuckRuns` (`stages.go:151`), `failure_class`,
`duration_ms`, heartbeats — exist as columns; nothing aggregates
them into an operational view.

## Scope

### 1. `GET /api/admin/system/health`

```go
mux.HandleFunc("GET /api/admin/system/health", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminSystemHealth))))
```

One response, sections mirroring the UI panels (BOOP-392):

- **Now**: counts by status (`pending`, `running`), oldest pending
  age, runs started in the last hour, jobs whose
  `last_heartbeat_at` is older than the reconciler's orphan grace —
  `ListStuckRuns` already encodes that grace
  (`stages.go:151`; the grace constants and their rationale live in
  `k8s_reconcile.go:129-171`, reuse them, do not restate them)
- **Performance**: review-duration p50/p95 over 7d and 30d
  (`percentile_cont` over `duration_ms` — Postgres is universal
  since BOOP-290), success rate over the same windows, split by
  failure class over 30d
- **Analysis conditions** (from `run_stats`, BOOP-385): median
  repo size, codegraph-initialized rate, median index ms over 30d —
  NULL-tolerant (`run_stats` is sparse until BOOP-386 ships)
- **Fleet**: per-tenant {runs 24h, failure count, stuck count} — one
  grouped query, not N queries

Everything read-only, `storeQueryTimeout`, 503 on store-nil — the
standard handler shape (`admin_metrics.go:27-41`).

### 2. Percentile guardrail

`p50/p95` over a window with <10 completed runs returns `null`, not
a number computed from three samples. The UI renders "insufficient
data". Same anti-lie instinct as BOOP-354's
`population_claim_supported`.

### 3. `openapi.yaml` + codegen

`AdminSystemHealthResponse` + section schemas; `make api-gen` both
targets same commit.

## Non-goals

- No Prometheus here (BOOP-321 owns export dedupe; a scrape target
  is a different consumer with different guarantees).
- No historical snapshot table — this endpoint computes live; the
  series endpoints own trends.
- No write actions (no "reconcile now" button — the reconciler is
  already a loop; a manual trigger is scope creep with its own
  failure modes).

## Acceptance

- Fixture store: 2 stuck runs (heartbeat past grace), 1 running, 5
  completed with known durations → the response's now/performance
  sections match hand-computed values; p95 with <10 samples is
  null.
- Non-admin → 403. Store error → 500 with the standard shape.
- api-drift green; `make -C apps/receiver test && make vet` green.

## Effort

~280 lines: ~160 store queries, ~60 handler, ~60 spec + tests.

## Related

- BOOP-392 — the page this feeds
- BOOP-385 — `run_stats`, whose aggregates land here
- BOOP-383 — run list for drill-down
- `stages.go:151` / `k8s_reconcile.go:129-171` — the stuck-run
  definition being reused
