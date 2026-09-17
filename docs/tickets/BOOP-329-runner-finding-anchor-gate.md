# BOOP-329: runner — enforce path+line at the lens and salvage what still misses

## Goal

Anchorless findings stop dying at the kill filter for want of a
format fix. The lens output schema requires `path` + `line`, one
bounded retry asks the lens to fill missing anchors, and residue
that still misses posts into the summary's unanchored section
instead of vanishing into `rejectedFindings`.

## Background

The 2026-09-17 retro of the last ten review runs found the anchor
gate is the dominant loss: 31 of 34 rejections across the window
are `no path:line` (91%), and several carried substance —
notably the `/api/me/tenants` mint-time-claim finding (boop#233,
run `96d26ac`) whose fix is now BOOP-328; the review raised it and
the format gate killed it. canon#5's `e5299f9` run rejected 9 of
16 emitted, all `no path:line`.

Today the gate is post-hoc only: `kill_filter.ts:126` rejects
whatever the lenses emit without anchors. The lens prompts ask for
path:line but nothing enforces it, and the only unanchored
salvage path is the narrator-failure body (`experts.ts:1175`,
"Findings without an inline anchor") — healthy runs have no such
section, so the residue ships nowhere the author reads.

## Scope

1. **Schema-level requirement**: lens dispatch validates each
   finding carries a non-empty `path` and an integer `line`
   (same shape the kill filter checks) before accepting the lens
   result.
2. **One bounded repair retry**: a lens result with missing
   anchors triggers a single repair call naming the offending
   findings and asking only for their path:line (cheap: the diff
   context is already in the prompt). No retry loop.
3. **Salvage**: findings that still miss route to a
   `salvagedUnanchored` list (not `rejectedFindings`); BOOP-332's
   "Also flagged" section renders them with a "no anchor" marker.
   They are excluded from inline posting (nothing to anchor) and
   from the blocking count (BOOP-330's ledger reads canonical
   anchored findings only — a salvaged blocking stays visible but
   never gates merge).
4. **Kill-filter unchanged**: it keeps rejecting
   post-retry failures of other kinds; `no path:line` as a
   rejection reason should drop to ~zero on healthy panels.
5. **Metrics**: the artifact's totals gain
   `anchorRetryUsed` / `salvagedUnanchored` so the per-lens panel
   shows which lenses habitually emit anchorless findings.

## Non-goals

- No change to the kill filter's duplicate and underweight gates.
- No auto-anchoring guesses (no "closest hunk" line inference —
  wrong anchors are worse than no anchors; the ±5 tolerance stays
  the cross-bot reconciler's, per `comments.ts:538`).
- BOOP-319's merge re-gate is unchanged (a refine merge still
  cannot move an id from rejected to posted; the salvage list is
  a third state, populated at first gate only).

## Acceptance

- Seeded lens result missing line on 2 of 3 findings: one repair
  call fires, both anchors filled, zero rejections.
- Seeded stubborn lens (line still missing after retry): finding
  lands in `salvagedUnanchored`, renders in BOOP-332's section,
  `rejectedFindings` empty of it.
- The `e5299f9` replay shape: 9 of 16 no longer rejected — 13+
  posted, remainder salvaged or legitimately dupes.
- The `96d26ac` shape replayed against today's code: the
  /api/me/tenants finding posts (or salvages) instead of dying.

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `kill_filter.ts` (the post-hoc gate this front-runs),
  `experts.ts:1175` (the existing unanchored section shape),
  BOOP-319 (the merge re-gate), BOOP-332 (the section the
  salvage renders into), BOOP-328 (the finding this rescues).
