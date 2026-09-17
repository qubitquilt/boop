# BOOP-323: runner — consolidate sibling test-gap findings into one matrix finding

## Goal

When the same gap class repeats across sibling surfaces ("no
coverage test" for the route matrix, for cross-tenant isolation,
for the adjudication load path), the experts must emit ONE finding
naming every surface — not N sibling findings that flood the
table, the inlines, and the ledger with one observation repeated.

## Background

The 2026-09-17 retro of higharc/canon#5 (run `059ba278`): 3 of the
5 posted findings were the same theme —

- F2 `internal/apiserver/server.go:75` — route registration table
  has no coverage test
- F4 `internal/apiserver/endpoints.go:115` — cross-tenant repo
  access path not explicitly tested
- F5 `internal/rulesvc/rulesvc.go:95` — LoadByTags coverage
  unverified through the plansvc entry point

All three are "the isolation/coverage matrix is untested" with
different anchors. The author reads three table rows, three
inlines, and three ledger entries for one decision. Sibling
findings also dilute the triage math (3 follow-ups where one
carries the same signal) and cost validator + narrator attention
per duplicate.

## Scope

1. **Expert prompt rule** (each lens file / the shared output
   rules): when the same gap class (missing test, missing
   observability, missing validation) recurs across sibling
   surfaces in the same subsystem, emit ONE finding whose body
   names every surface, plus one inline per surface whose body
   references the finding ("part of the isolation-matrix test
   gap: <finding id>"). The finding anchors to the highest-blast-
   radius surface.
2. **Kill filter nudge (mechanical, cheap)**: when ≥ 3 kept
   findings share a severity + a "no test/coverage" title shape
   and their paths share a parent directory, log the cluster in
   the run log (`test-gap cluster: 3 findings, 1 theme`) so the
   narrator is told to present them as one row with multiple
   anchors — no rejection, presentation only.
3. **Narrator guidance**: one sentence in the narrate prompt — a
   cluster flagged by the kill filter renders as one table row
   whose Summary cell lists the surfaces; the inlines carry the
   per-surface detail.

## Non-goals

- No semantic/ML clustering — prompt rule + mechanical
  title-shape signal only.
- No severity change: the matrix finding keeps the highest
  sibling's severity.
- Findings that merely share a file are NOT a theme; the rule is
  gap-class + sibling surfaces.

## Acceptance

- Lens prompt carries the consolidation rule.
- Seeded kill-filter input with 3 same-shape test-gap findings in
  one package → the cluster log line fires; narrator input marks
  them as one row.
- Live spot check on the next review of a test-heavy PR: the
  posted table shows one matrix finding instead of N siblings
  (streams digest confirms).
