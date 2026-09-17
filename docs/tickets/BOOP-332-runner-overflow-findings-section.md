# BOOP-332: runner — post what the 8-inline cap hides ("Also flagged" section)

## Goal

Every posted finding is visible in the PR comment: the ones
beyond the 8-inline cap or left out of the narrator's table render
in an "Also flagged (not inlined)" section instead of existing
only in the local artifact bundle.

## Background

The 2026-09-17 retro of the last ten review runs measured the
invisible tail across the window: product#23929 (`10ffe7f4`)
posted 13 findings but the comment's table carries 8 — 5 of 13
(38%) invisible on GitHub; product#23816 (`8989582`) 10 posted / 6
tabled; boop#233 (`96d26ac`) 9 posted / 4 tabled. The machinery
already tracks the gap — `summary_reconcile.ts` computes
`canonicalFolded` (narrator-fold + reconciler-drop) into
`state.dedupeRecord` (`workflow.ts:1977`), and it surfaces in
`findings.json` as `folded` — but nothing renders it for the
author. The narrator-failure path already proves the shape:
`experts.ts:1175` renders a "Findings without an inline anchor"
section when narration dies.

The inline cap itself stays (8 review comments is a deliberate
noise bound); the cap must stop being a visibility bound.

## Scope

1. **Compute the invisible set** in `postReview`: posted
   canonical findings with neither an inline comment nor a kept
   table row (union of `dedupeRecord`/`canonicalFolded` and
   posted-beyond-cap). Visible = inlined ∨ tabled.
2. **Render the section**: after `## Inline comments`, before
   `## Non-Issues` — one row per invisible finding: id, severity
   tag, path:line (or "no anchor" for BOOP-329's salvage residue
   once it lands), title fragment. Hard cap 12 rows; beyond that
   a pointer to the bundle (the Artifacts block already carries
   `findings.json`).
3. **Contract update**: BOOP-319's posted-vs-comment
   reconciliation invariant (posted − unanchored == comment rows
   + folded) gains the overflow term: posted − unanchored ==
   comment rows + folded + overflow rows. The reconciler emits
   the overflow list so the invariant stays checkable.
4. **Kill filter's `folded` semantics stay**: duplicate-folded
   findings (same path:line, longer body kept) do not render —
   only canonical findings that survived the filter.

## Non-goals

- No change to the 8-inline cap or the kill filter.
- No rendering of rejected findings (they live in the bundle by
  design; BOOP-329 owns the salvage path for anchorless ones).
- No reordering of the existing sections.

## Acceptance

- The `10ffe7f4` replay shape: 13 posted → 8 inlines + 5 overflow
  rows, each with id + severity + anchor.
- Seeded run where the narrator folds a finding into prose: the
  fold still happens, the row appears in the overflow section
  (blocking ones route through BOOP-330's append first).
- The reconciliation invariant (with the overflow term) holds on
  all seeded shapes; BOOP-319's tests updated for the new term.
- A summary with zero invisible findings renders no section
  (never an empty heading).

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `summary_reconcile.ts` (`canonicalFolded` — the source of
  truth), `experts.ts:1175` (the existing unanchored section to
  mirror), BOOP-319 (the contract this extends), BOOP-329 (the
  salvage feed), BOOP-330 (blocking findings get tabled before
  this section sees them).
