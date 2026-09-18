# BOOP-319: runner — meta-review refine merge must re-gate findings and dedupe telemetry

## Goal

Close the merge-path hole where a refine re-pass re-admits a
kill-filter-rejected finding into `state.findings` and re-appends
snapshot telemetry rows for experts it did not re-run.

## Background

The 2026-09-17 retro of higharc/canon#5 (run `059ba278`, sha
`5f2c25d`) caught it live:

- Validator pass 1 revised one finding → the refine re-pass
  dispatched `coupled-invariants` → runExperts **skipped it**
  (already in the dispatch snapshot) and returned the snapshot's
  findings — the raw pre-kill-filter set, including
  `raw-db-models-to-api-layer` which the kill filter had rejected
  minutes earlier ("no path:line").
- The merge re-admitted it: `findings.json` ships the same id in
  BOTH `posted` (path-only, no line) and `rejected`. The ledger's
  posted-vs-comment contract (posted + rejected == comment rows +
  folded) no longer reconciles: 6 posted, 5 comment rows, folded 0.
- The merge also re-appended the snapshot's `lensTelemetry` rows
  for `scenario-walk` and `cross-module-coupling` — telemetry.json
  perLens shows 5 rows for 3 experts (two byte-identical pairs),
  the posted comment's lenses list says
  `scenario-walk, cross-module-coupling, scenario-walk,
  coupled-invariants, cross-module-coupling`, and the Prometheus
  export carries duplicate series (see BOOP-321).

Root shape: `runExperts` on an all-skipped pass returns the
snapshot's full findings/telemetry, and the meta-review merge
treats that as if it were fresh work from the affected experts
only.

## Scope

1. **Slice, don't re-merge the world** (`workflow.ts`
   metaReviewSubStage, the `refine re-pass merged` path): when
   merging a re-pass result, take only the affected experts'
   slices — `result.findings` filtered to the re-dispatched names
   (or `snapshot.findingsByExpert[name]`), and the matching
   telemetry rows. Never re-append rows for experts the re-pass
   did not re-run.
2. **Re-gate**: findings entering via the merge must pass the same
   path:line anchor gate the kill filter applies. A finding the
   kill filter rejected stays rejected; a merge may never move an
   id from `rejectedFindings` into `findings`.
3. **Telemetry dedupe** (defense in depth): the merge dedupes
   `lensTelemetry` by lens — one row per lens, first occurrence
   wins.
4. **Invariant tests**: after a seeded refine merge (a) every
   `state.findings` entry carries path + integer line, (b) no id
   appears in both `findings` and `rejectedFindings`, (c)
   `lensTelemetry` has exactly one row per distinct expert, (d)
   the `totals` in the artifact reconcile (posted − unanchored ==
   comment rows + folded).

## Non-goals

- No change to the dispatch snapshot format.
- No change to the challenge→refine loop's pass budget (loop
  stopping semantics are BOOP-320).

## Acceptance

- Seeded refine re-pass where the affected expert is
  snapshot-skipped: `state.findings` and `lensTelemetry` are
  byte-identical to pre-pass; the log says the re-pass produced
  no fresh work.
- Seeded re-pass returning a pathless finding: it stays in
  `rejectedFindings`; `posted` never gains it.
- Replay of the canon#5 shape: 3 experts → 3 telemetry rows, and
  the lenses line in the comment lists 3 lenses.
