# BOOP-387: runner — persist run.jsonl in production runs

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Production runs have **no persisted log**. The runner accumulates
every log line as JSON into the `runLog` buffer (`index.ts:93-121`)
— level, stage, message, and extras, one JSON object per line — but
the artifact upload of that buffer is local-mode only
(`types.ts:314-322`: "Production runs leave this unset — the log
already streams to stdout where kubectl logs picks it up"). A Job
pod is GC'd after the run, so 30 minutes later the exact call
sequence (model, promptBytes, expert failures, stage transitions)
is gone. The run.jsonl artifact exists for exactly the operator
chasing a partial failure; production just never uploads it.

## Scope

### 1. Upload at end-of-run

In the end-of-run path (where `state.runLog` is already mirrored
onto state, `workflow.ts:653-658`), encode the accumulated lines as
one `run.jsonl` artifact and upload through the existing
presign → PUT → index chain (`uploadArtifact`,
`artifacts.ts:207-266`).

### 2. New artifact kind `logs`

`ArtifactKind` gains `"logs"` (`artifacts.ts:174-180`). This is a
two-sided contract:

- runner: the union member
- receiver: the kind whitelist in the presign/index/presign-get
  handlers (the same "kind whitelist + safeObjectKey" validation
  BOOP-274d reuses, `tenant_artifacts.go:95+`)

Both sides in the same commit; the OpenAPI artifact-kind enum (if
the schema enumerates kinds) regenerated in the same commit. Check
`apps/api/openapi.yaml` for an artifact kind enum before assuming
it is a free string.

### 3. Size bound

`runLog` is unbounded today. A runaway run (retry loops, verbose
tool output) must not turn into a runaway artifact:

- Tail-truncate at 10 MB: if the buffer exceeds the cap, keep the
  **last** N MB (the end is where failures live) and prepend one
  JSON line `{"level":"INFO","stage":"logs","msg":"run.jsonl
  truncated, dropped first N lines"}`.
- Log the truncation decision to stdout so it is visible even when
  the artifact upload itself fails.

### 4. Best-effort, after everything else

Upload order: run.jsonl goes **last**, after the telemetry index
flush — a failed log upload must never delay or evict the
cost/finding payloads. It rides the same circuit breaker; when the
breaker is open, the log is simply lost (stdout had it).

## Non-goals

- No live streaming (BOOP-389), no receiver-side log index beyond
  the existing artifacts table row.
- No per-stage stream sinks in production (`streamsDir` stays
  local-mode, `workflow.ts:1046`) — BOOP-315's JSONL streams are a
  different, larger payload; revisit only if run.jsonl proves
  insufficient.
- No structured-log schema changes; run.jsonl inherits exactly what
  the accumulator already produces.

## Acceptance

- A production-shaped run (dashboard env set, no `BOOP_LOCAL_*`)
  ends with a `logs` artifact row in the receiver's artifacts table
  whose bytes round-trip to the original `runLog` lines.
- A test forces the 10 MB cap and asserts the truncation marker is
  the first line and the tail survives.
- `pnpm --filter boop-runner test` green; the artifact-kind whitelist
  change is covered receiver-side (`make -C apps/receiver test`).

## Effort

~120 lines: ~50 upload, ~30 kind + whitelist, ~40 tests.

## Related

- BOOP-222 — the artifact chain this rides
- BOOP-388 — the admin read endpoint for this artifact
- BOOP-315 — the local-mode stream sinks this deliberately does not
  productionize
- BOOP-324 — artifact diet; a single bounded log file is the
  exception, argued for here, not a reversal
