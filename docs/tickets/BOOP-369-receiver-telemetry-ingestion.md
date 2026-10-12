# BOOP-369: receiver — telemetry ingestion rejects and fails silently

## Goal

The runner's dashboard POSTs (aggregate telemetry, per-lens
telemetry) must either land or fail loudly on both sides. In
the #377 incident, three runs out of three lost telemetry,
each differently, and the receiver logged nothing at all.

## Background

Evidence from the qubitquilt/boop#377 recovery
(2026-10-11, job `boop-qubitquilt-boop-377-d50aaf0`):

- **Run 1 (degraded):** `dashboard post rejected` —
  `POST /api/runs/{id}/telemetry` → 400. Proven at source:
  every expert call failed, so `telemetryFromUsage` sends
  `model: ""` (`apps/runner/src/lib/openrouter/telemetry.ts:72`),
  and `RecordTelemetry` rejects an empty model
  (`internal/webhook/runs_post.go:96-99`). A run whose
  experts all failed is exactly the run whose cost and error
  telemetry matter most on the dashboard; today it is
  dropped.
- **Run 3 (healthy):** `dashboard post failed` ×2 —
  `POST /api/runs/{id}/lens_telemetry` → 500 on both attempts
  (`POST_RETRIES=1`, `apps/runner/src/lib/dashboard.ts:23`),
  then dropped for good. The receiver had one pod, zero
  restarts, and **zero WARN/ERROR lines** in the 2h window —
  yet every 500 branch in `RecordLensTelemetry` logs a
  `Warn` first (`runs_post.go:467-469`). So the request
  either never reached that handler or reached an unlogged
  path; unexplained as of this ticket. `isForeignKeyError`
  handles Postgres SQLSTATE 23503 correctly
  (`runs_post.go:488-497`), so the obvious FK-race suspect
  is already covered. **Update (2026-10-11 evening batch,
  run `boop-qubitquilt-boop-377-d50aaf0` completion):** the
  receiver DID log the cause — `record lens telemetry` WARN
  at 13:39:47, twice, `duplicate key value violates unique
  constraint "lens_telemetry_run_id_lens_key" (SQLSTATE
  23505)` for lens `decisions:verdict`. The earlier 500s
  were this same shape: the runner re-posted a
  `(run_id, lens)` row the table already holds (the unique
  constraint is real: `lens_telemetry_run_id_lens_key`). The
  fix is an upsert — `ON CONFLICT (run_id, lens) DO UPDATE`
  — or the runner dropping the duplicate before the POST;
  the 500 branch here is the insert colliding, not a
  missing handler.
- **Run `boop-qubitquilt-boop-377-67cf383` (14:48 UTC,
  review #3):** the empty-model 400 reproduced on a run that
  was NOT a total expert failure — its aggregate telemetry
  carried `model: ""` while its `orchestrator` lens row
  named `z-ai/glm-5.3-flash` (11,381 in / 1,413 out). The
  producer is the zero-findings placeholder's
  `emptyTelemetry()` (`experts.ts:1100-1144`, see BOOP-371):
  the aggregate ignores the lens rows' model, and the lens
  row only has one because `buildOrchestratorLensRow` falls
  back narrate → walkthrough → classify (`index.ts:661`) —
  the placeholder's narrate model is `""`, which is falsy,
  so the walkthrough's model won. The normalization in
  scope 2 should backfill the grouping model from the lens
  rows when the aggregate carries none.
- **Net effect:** the run-detail telemetry and lenses blocks
  (BOOP-281's tabs) and the admin cost views read empty for
  a healthy 8-minute run, and the dashboard telemetry POST
  400'd on the degraded one. This is why the run "didn't
  produce anything" from the operator's chair even though
  the PR comment worked.

The observability gap compounds both: the receiver's 400
branches return `http.Error` without logging
(`runs_post.go:93-98`), and the runner's reject log carries
only `{url, status}` — the response body (which names the
branch: "bad json" vs "model is required") is discarded.

## Scope

1. Reproduce both failures against a local receiver first —
   the telemetry 400 is deterministic
   (`buildTelemetry(null, err)`); the lens_telemetry 500
   needs pinning. The reproduction decides the shape of 3.
2. Receiver: accept a telemetry POST with an empty `model`
   when a failure field is set — a failed run's row should
   land (model empty) rather than 400. Normalize the stored
   value for the dashboard's model grouping when empty.
3. Receiver: log every telemetry-class 4xx/5xx with the
   reason (run, endpoint, reason) — including the 400
   branches that return silently today.
4. Runner: include the response body in the
   `post rejected` / `post failed` log fields so the next
   incident is diagnosable from the runner side alone.
5. Fix whatever the 500 reproduction points at. If it is the
   run-not-yet-persisted race reaching a branch
   `isForeignKeyError` misses, EH-002's 202 fallback is the
   shape; if the Warn itself is missing, check the logger's
   level wiring.
6. Docs in the same commit: `docs/runner.md` (the telemetry
   POST contract) and `docs/receiver.md` (the ingestion
   endpoints) — the empty-model rule and the new log lines.

## Non-goals

- No schema change to `lens_telemetry` or the aggregate
  telemetry table.
- No retry-loop redesign: `POST_RETRIES=1` is deliberately
  shallow (BOOP-307 covers LLM-call retries, not dashboard
  POSTs), and the runner is right to prefer posting the
  review over fighting the dashboard.
- No change to artifact POSTs (`/artifacts/presign|index`),
  which share `postWithRetry` — their failure modes are not
  observed in this incident. If the fix generalises for
  free, note it in the PR.

## Acceptance

- A run with zero successful LLM calls posts telemetry that
  lands (no 400, row present with the error context).
- The lens_telemetry 500 is fixed, or produces a receiver
  log line identifying its cause on every occurrence.
- Every telemetry-class 4xx/5xx logs a reason on the
  receiver.
- `make -C apps/receiver test` and `pnpm test` (runner)
  pass.

## Risk

Low on the receiver (one accept-path widening plus log
lines). The one judgment call is the empty-model
normalization for the dashboard's by-model grouping — settle
it before the code, per the house rule.

## Related

- BOOP-222 — the artifact capture/upload module that shares
  the POST machinery.
- BOOP-281 — the run-detail tabs that read this data.
- EH-002 (`runs_post.go:453-465`) — the existing 202
  fallback for the not-yet-persisted race.
- BOOP-368 — the range half of the same incident.
- BOOP-371 — the zero-dispatch placeholder whose
  `emptyTelemetry()` produces the empty-model aggregate on a
  run that did make LLM calls.
