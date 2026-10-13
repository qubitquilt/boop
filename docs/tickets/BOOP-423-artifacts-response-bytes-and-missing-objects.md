# BOOP-423: artifacts — response artifacts capture prompt bytes, and indexed objects are missing from RUSTFS

> Renumbered from BOOP-372 (2026-10-13, off the 371–374 collision; see the numbering note in README.md): the number collided with the landed PR-entity wave ticket of the same number. The PR-entity numbers win, per the repo renumbering precedent (`eda9332`).

## Goal

The artifact trail must hold what it claims: a `response`
artifact carries the model's response bytes, and every row in
`artifacts` resolves to a downloadable object. Today both are
broken, which deletes the primary evidence for
investigations like BOOP-422.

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
`uploaded_at` set). The upload chain cannot produce an
indexed-but-absent row today: `putBytes` throws after
exhausted retries and the `catch` in `uploadArtifact`
prevents the index POST (`apps/runner/src/lib/artifacts.ts:240-246`, `:249-258`),
so every indexed row's PUT returned 2xx. The object was
accepted and is now absent — RustFS-side deletion
(retention/object-lock), a PUT landing on a different
endpoint or bucket than the GET presign serves (the
`PublicEndpoint` wiring, `presign.go:112`), or an
intermediary 2xx that did not persist. The upload's
best-effort swallow remains true for the *failure* path (a
failed upload skips the index and never blocks the review,
`apps/runner/src/lib/artifacts.ts:21`) — but the swallowed failures are invisible
in the pod logs (see BOOP-424), so nothing on any surface
distinguishes "captured" from "skipped" for the runs where
the index is thin.

Net effect: the run-detail artifact tab and any
post-incident forensics read intact rows over missing or
wrong bytes. BOOP-422's mechanism question ("which classify
early exit fired?") is exactly the kind of question the
response artifacts were meant to answer.

## Scope

1. Runner: fix the response capture to pass the completion
   bytes (find the call site that forwards the request
   payload as the response artifact body — the shared sha256
   in the index makes it deterministic to reproduce locally
   with the offline harness).
2. Pin defect 2's mechanism before writing a fix — the
   runner-side chain is already correct (index only follows
   a 2xx PUT), so the fix lives on whichever side the
   reproduction fingers. Reproduce against the dev RUSTFS:
   presign → PUT → immediate GET → delayed GET, then
   discriminate the three suspects: endpoint/bucket mismatch
   between the PUT and the GET presign (the
   `PublicEndpoint` wiring, `presign.go:112`),
   RustFS-side retention or object-lock deleting the object
   after acceptance (`RUSTFS_BUCKET_RETENTION_DAYS`), or an
   intermediary 2xx that did not persist. An ops-side cause
   is recorded in `docs/operations.md`; a code-side cause
   gets the fix here.
3. Receiver: log the index POST's artifact count at INFO
   with the run id, so a run with 0 indexed rows is visible
   server-side too.
4. Docs in the same commit: `docs/runner.md` (artifact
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
  `presign-get`.
- The dev-RUSTFS reproduction in scope 2 names the cause of
  defect 2 in writing, and the failing side is fixed or
  recorded in `docs/operations.md`.
- `pnpm test` (runner) passes, including the artifact
  capture tests.

## Risk

Low. The capture fix is a payload swap; the pin-first scope
means the defect-2 fix lands only where the reproduction
points. The one judgment call is the fix direction if the
cause is the `PublicEndpoint` wiring (receiver config, not
runner code) — settle before the code per the house rule.

## Related

- BOOP-222 — the artifact capture/upload module.
- BOOP-221 — the presign trio; `presign-get` is the read
  path used to confirm both defects.
- BOOP-422 — the investigation this evidence gap blocked.
- BOOP-424 — the log truncation that hides the swallowed
  PUT failures.
- BOOP-369 — same incident family; the telemetry POSTs
  share `postWithRetry` machinery.
