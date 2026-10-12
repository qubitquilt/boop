# BOOP-372: artifacts — response artifacts capture prompt bytes, and indexed objects are missing from RUSTFS

## Goal

The artifact trail must hold what it claims: a `response`
artifact carries the model's response bytes, and every row in
`artifacts` resolves to a downloadable object. Today both are
broken, which deletes the primary evidence for
investigations like BOOP-371.

## Background

Two independent defects, both from the 2026-10-11 #377 runs.

**Defect 1 — response artifacts carry prompt bytes.** The
runner's own artifact index for `boop-qubitquilt-boop-377-67cf383`
records, for both OpenRouter calls:

```
prompt    openrouter-mv3xueta2-prompt.json     5628b  sha256 7b178cb9…
response  openrouter-mv3xueta2-response.json   5628b  sha256 7b178cb9…   ← same
prompt    openrouter-mv3xugxu3-prompt.json    10918b  sha256 1136ff93…
response  openrouter-mv3xugxu3-response.json  10918b  sha256 1136ff93…   ← same
```

Response sha256 equals prompt sha256 and byte counts are
identical — the response capture passes the prompt payload
where it means to pass the completion. Downloading both via
`presign-get` confirms it: the prompt objects are the real
prompts; the response objects (where they exist at all — see
defect 2) hold prompt JSON.

**Defect 2 — indexed objects missing.** Several indexed
rows return `NoSuchKey` from RUSTFS via `presign-get`:
both `response` objects above, the run's `diff/diff.json`,
and the *entire* artifact index of the sibling run
`boop-qubitquilt-boop-377-6af6b03` (the row exists,
`uploaded_at` set). `uploadArtifact` is deliberately
best-effort — a failed PUT is swallowed and never blocks the
review (`artifacts.ts:21`, "upload failed" emit at ~252) —
but the index POST records the row regardless, so the
receiver marks artifacts uploaded that never landed. The
swallowed failure is also invisible in the pod logs (see
BOOP-373), so nothing on any surface distinguishes "captured"
from "recorded but absent".

Net effect: the run-detail artifact tab and any
post-incident forensics read intact rows over missing or
wrong bytes. BOOP-371's mechanism question ("which classify
early exit fired?") is exactly the kind of question the
response artifacts were meant to answer.

## Scope

1. Runner: fix the response capture to pass the completion
   bytes (find the call site that forwards the request
   payload as the response artifact body — the shared sha256
   in the index makes it deterministic to reproduce locally
   with the offline harness).
2. Runner: include the PUT outcome in the artifact index —
   either index only after the PUT succeeded (reorder
   presign → PUT → index, which the chain already is; then
   the bug is that the index step ran after a swallowed PUT
   failure) or add a `uploaded: false` state the receiver
   renders honestly. The first is simpler: an index POST
   that follows a failed PUT should not happen.
3. Receiver: log the index POST's artifact count at INFO
   with the run id, so a run with 0 indexed rows is visible
   server-side too.
4. Pin defect 2's cause: reproduce the NoSuchKey shape
   locally (presign → PUT → index → immediate GET) against
   the dev RUSTFS; if the PUT is what failed, the runner-side
   fix in 2 closes it; if objects vanish after a successful
   PUT, that is the bucket retention
   (`RUSTFS_BUCKET_RETENTION_DAYS`) or object-lock
   configuration — an ops change, recorded in
   `docs/operations.md`.
5. Docs in the same commit: `docs/runner.md` (artifact
   capture contract) and `docs/receiver.md` (the index
   endpoint) — what a row in `artifacts` guarantees.

## Non-goals

- No change to the best-effort principle: a failed artifact
  upload must still never block or fail the review. The fix
  makes the record honest, not the upload mandatory.
- No backfill migration for the missing historical objects —
  the rows can stay; the run detail page should tolerate
  absent objects (it must already, it just cannot tell).

## Acceptance

- A local review run's response artifacts contain the
  completions (sha256 differs from the prompt's).
- Every row the index POST records resolves via
  `presign-get`; a failed PUT prevents the index row.
- The dev-RUSTFS reproduction in scope 4 names the cause of
  defect 2 in writing.
- `pnpm test` (runner) passes, including the artifact
  capture tests.

## Risk

Low. The capture fix is a payload swap; the index-after-PUT
ordering is the chain's intended shape. The only judgment
call is whether index-after-failed-PUT should drop the row
(silently) or record `uploaded: false` (honest, new render
state) — settle before the code per the house rule.

## Related

- BOOP-222 — the artifact capture/upload module.
- BOOP-221 — the presign trio; `presign-get` is the read
  path used to confirm both defects.
- BOOP-371 — the investigation this evidence gap blocked.
- BOOP-373 — the log truncation that hides the swallowed
  PUT failures.
- BOOP-369 — same incident family; the telemetry POSTs
  share `postWithRetry` machinery.
