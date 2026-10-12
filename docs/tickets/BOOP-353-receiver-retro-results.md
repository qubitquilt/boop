# BOOP-353: store + receiver — accept retrospective results

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-413 runs the gate) and the sampler ships disabled.


## Goal

The write path. The retro Job posts its analysis; this ticket persists it into BOOP-349's tables and recomputes `retro_themes`.

Without it the feature has an expensive producer and no consumer.

## Background

The shape is the one every runner POST already follows: `MaxBytesReader`, `checkJobToken(r, jobName)` on the URL `:id`, upsert-or-409, **202 when the run row is not visible yet** so the runner retries rather than drops.

That 202 behavior is deliberate and load-bearing. The runner-side helpers return `store.ErrUnknownRun` for anything that can hit a missing run, and the POST handlers map it to 202 specifically so a write that races a not-yet-visible run is retried on the next stage instead of lost. A retrospective's result arriving seconds after its target run row is exactly the race this exists for.

## Scope

### 1. `internal/webhook/retrospective_results.go`

```go
func (h *Handler) RetroResultPost(w http.ResponseWriter, r *http.Request)
```

| Aspect | Value | Why |
|---|---|---|
| Auth | `checkJobToken(r, jobName)` | HMAC anchored on the URL `:id`, same as every runner POST. A token from Job A cannot post a result for Job B. |
| Body cap | `MaxBytesReader` 64 KiB | Matches `runs_post.go` / `findings.go`. |
| Parse | `decodeJSONRequest` | The shared 4 KiB-capped decoder — except this needs a larger cap; see below. |
| Missing run | **202** + `ErrUnknownRun` | Retry, per the existing convention. |
| On success | **200** + `{ retrospective_id, observations_written }` | The runner can log what landed. |

**The 64 KiB body cap is a real constraint, not a default.** A 25-finding retrospective with three evidence pointers each and a `suggested_change` per observation can exceed it. Two options, and this ticket takes the second:

- Raise the cap to 512 KiB. Simple, and lets a runaway retro ship a 4 MB body.
- **Have the retro Job POST the narrative as an artifact** (kind `prompt` / `response`, via the existing presign path) and POST only **references + the counters** here. Keeps the hot row small, puts the bulk in RustFS where retention is already configured, and reuses machinery that exists.

The second is why BOOP-346's exit criterion includes "cite ≥1 concrete pointer" — the pointers have to be resolvable, which means either a RustFS key or a DB row id, not prose.

```json
{
  "verdicts": [ { "finding_id": "B-1", "verdict": "true_positive", "rationale": "confirmed by 3 reactions" } ],
  "observations": [
    {
      "subsystem": "kill_filter",
      "signature": "kill-filter.over-reject.no-anchor",
      "severity": "high",
      "claim": "9 of 34 rejected findings had no path:line anchor",
      "evidence": ["artifact-index.json", "findings:rejected_reason=no path:line"],
      "suggested_change": "Front-run the anchor gate at the lens boundary (BOOP-329) so findings do not reach the kill filter without path+line",
      "finding_id": null
    }
  ],
  "notes": { "validator_unavailable_share": "0.00", "narrate_failed": "false" },
  "counters": {
    "findings_total": 34, "true_positives": 22, "false_positives": 4,
    "severity_mismatch": 3, "observations_count": 6,
    "retro_cost_usd": 0.041, "retro_input_tokens": 84210,
    "retro_output_tokens": 6120, "model": "…"
  }
}
```

`verdicts` are **not stored as rows**. They are per-run analysis whose product is the observations, and the counters already carry the aggregate. Storing verdicts would mean a third table for something no rollup reads. They stay in the retro's own artifact (BOOP-352 step 3) for anyone who wants the detail.

### 2. `store.WriteRetroResult`

One transaction:

1. `FinishRetrospective` — counters, cost, model, `ended_at`, `status`.
2. `ReplaceObservations` — DELETE + INSERT in the same tx. **Re-analysis replaces rather than appends**, so a corrected run does not leave two contradictory observation sets.
3. `RecomputeRetroThemes` — for the affected `(signature, subsystem)` rows only. See BOOP-349 for why this is a recompute and not a trigger.

Any error rolls the whole thing back. A half-written retrospective that counts as `succeeded` but has three of its six observations is worse than a failed one.

A second POST for the same `run_id` is an **upsert on `UNIQUE (run_id)`**, not a 409. The retro Job may retry after a transient failure, and a duplicate-submission 409 would turn a retry into a permanent failure.

### 3. Route

```go
mux.HandleFunc("POST /api/runs/{id}/retrospective", h.RetroResultPost)
mux.HandleFunc("GET  /api/runs/{id}/retrospective", h.RetroResultGet)
```

Both in the runner-POST block near `telemetry` / `findings`. The GET is what BOOP-352's fetch layer and the admin view read.

### 4. Status lifecycle

`UpdateRetrospectiveStatus` (BOOP-349) transitions `pending → running → succeeded | failed | skipped`. The reconciler does **not** drive this — a retro Job has no `runs` row and is excluded from reconciliation by BOOP-351. The Job is the only writer, which means **a retro Job that OOMs or is evicted leaves the row at `running` forever.**

That needs handling: the retention-style sweep marks rows stuck at `running` past a deadline as `failed`. Reuse `ListStuckRuns`'s shape (`store/stages.go:151`), called from the BOOP-350 loop's tick rather than a seventh goroutine.

## Non-goals

- No validation of `signature` against a known set. It is free-form by design — BOOP-346's exit criterion that ≤15 distinct signatures appear across a corpus is a rubric-tuning signal, not a schema constraint. A closed enum would make a genuinely new observation mode a migration.
- No `Verdict` table (see above).
- No OpenAPI coverage in this ticket. Runner POSTs are not in `apps/api/openapi.yaml` — the spec covers the auth/tenant/admin surface only, and the runner POSTs are deliberately out of it. BOOP-354 adds the admin *read* surface, which is in scope for the spec.
- No change to how a review's own results are stored.

## Acceptance

- A valid POST writes the retrospective row, replaces its observations, and updates `retro_themes`.
- A second POST for the same `run_id` replaces rather than duplicating, and `observations_count` matches the second set.
- A POST for an unknown run returns 202 and writes nothing.
- A POST with a token minted for a different Job name returns 401.
- A body over the cap is rejected and writes nothing.
- `ReplaceObservations` inside a failing `RecomputeRetroThemes` rolls the whole transaction back — the row is not left `succeeded` with partial observations.
- A retrospective Job killed mid-run leaves the row at `running`; the sweep marks it `failed` past the deadline.
- Malformed JSON in `observations[]` (missing `subsystem`, bad `severity`) is rejected by the DB CHECK rather than silently stored.

## Effort

~300 lines including tests.

## Related

- BOOP-349 — `retrospectives`, `retrospective_observations`, `retro_themes`, `ReplaceObservations`, `RecomputeRetroThemes`
- BOOP-352 — the producer
- BOOP-350 — the loop that runs the stuck-row sweep
- BOOP-348 — `validator_reason` feeds the `validator_unavailable_share` note in the autopsy pass