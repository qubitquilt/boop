# BOOP-416: artifacts — a same-SHA re-run must not clobber the prior run's objects

**Found by:** the 2026-10-12 dogfood of the auto-fix wave (PR #396).
The PR's first review failed on an OpenRouter outage; the manual
recovery deleted the dead Job and re-triggered, which submitted a
**second** run on the same head SHA and therefore the same Job name
prefix (`boop-qubitquilt-boop-396-66275a3`). Both runs wrote their
artifacts under the same `<jobName>/<kind>/<filename>` keys — the
second run's fixed-name files (`summary.json`, `diff.json`,
`artifact-index.json`, the `logs` artifact) overwrote the first
run's. The failed run's evidence is unrecoverable.

## Goal

A run's artifacts must be addressable by (run, kind), not by (job
prefix, kind) alone — a re-run of the same head SHA must never
silently overwrite another run's evidence.

## Background

Three structural facts combine:

- The object key is `<jobName>/<kind>/<filename>`
  (`presignArtifact`, `artifacts.go`) and the filename is fixed for
  whole-run artifacts (`summary.json`, `diff.json`).
- A re-trigger of a **failed** Job reuses the Job name
  (`checkJobSlot` deletes the dead Job and lets the fresh one claim
  the name — the `jobSlotFailed` path). Same SHA → same name.
- `jobbuilder.go` stamps per-run data (`BOOP_REVIEW_NUMBER`,
  `BOOP_PARENT_RUN_ID`) into the env, but the artifact key is built
  from the Job name only.

Per-iteration artifacts dodge this by accident
(`artifactStamp()`'s monotonic per-process suffix —
`tools.ts`/`artifacts.ts`), but anything with a fixed filename is a
clobber. The `-r{N}` lineage naming (BOOP-377's on-demand re-review)
produces a fresh Job name and is safe; the plain webhook re-trigger
path is not.

The overwrite also silently defeats the BOOP-374/375 machinery: the
receiver's `pr_summaries` row was upserted by the SECOND run's index
payload, so the DB and the object store stay consistent — but the
FIRST run's `runs` row still points at artifacts that no longer
hold its bytes.

## Design sketch (settled at implementation time, one product call first)

Two viable directions; the product decision is which tradeoff the
operator is buying:

1. **Run-scoped keys** (preferred): the receiver stamps the run id
   (or the review number it already computes) into the presign key —
   `<jobName>/r<N>/<kind>/<filename>`. Cost: every artifact key
   gains a segment, and the run-detail read paths (presign-get by
   id) already go through the artifacts table, so the key change is
   contained; retention keys off the table, not the prefix.
2. **Lineage naming for failed-run re-triggers**: extend the
   BOOP-377 `-r{N}` suffix to the failed-Job re-create path, so the
   second run gets a fresh Job name (and the store's parent-run
   lineage). Cost: the Job name appears in leases, dedupe, the
   webhook contract, and operator tooling (`kubectl get jobs`
   muscle memory) — a bigger blast radius for the same guarantee.

Direction 1 keeps the fix inside the artifact subsystem, which is
where the invariant lives.

## Non-goals

- No retroactive recovery of the overwritten objects (the failed
  run's bytes are gone; the loss is recorded here so the pattern is
  recognized, not re-chased).
- No change to the per-iteration stamping (already unique).
- No retention change.

## Acceptance

- A receiver test: two runs sharing a Job name produce two disjoint
  object keys, and run-detail reads each run's own bytes.
- The failed-Job re-create path (`jobSlotFailed` → delete → create)
  is covered by the same test.
- No change in the wire contract for the runner (the presign
  request gains nothing; the receiver owns the key).

## Effort

Receiver-side only, ~150 lines including tests.

## Related

- BOOP-375 — the pr_summaries machinery the index payload feeds
- BOOP-377 — the `-r{N}` lineage naming (direction 2's precedent)
- BOOP-372 — the artifact-integrity audit that found the sibling class
- BOOP-222 — the artifact capture/upload origin
