# BOOP-317: runner — credit in-place fixes in the prior-findings classifier

## Status

Landed with the PR entity wave as its prerequisite (PR #380; `e011337`). Exit-criterion verification: not recorded.


## Goal

Make the prior-findings classifier credit fixes that edit code in
place. Today "fixed" fires only when the file is deleted or the
anchor line is beyond EOF, so a real 2-line fix at (or beside) the
anchor reads as "still-open" and the delta tracker under-reports
what the author actually addressed.

## Background

The 2026-09-16 multi-run metadata audit of qubitquilt/boop#233
(runs.jsonl chain `00917bf → b96692f`): the b96692f run seeded 17
findings from the c227050 ledger and classified **0 fixed / 6
still-open / 11 not-verifiable** — yet that same commit (b96692f)
landed fixes for eight findings from the c227050 review.

- The three bundleDir variants (`workflow.ts:923`, the localMode
  gate) were substantively fixed by the O2 edit a few lines above
  the anchor, but classifyOne read "line 923 is unchanged in the
  new diff" — the ±5 diff window missed the edit once lines
  shifted.
- The 11 "not verifiable" are the fix regions the diff did touch;
  they are honest but carry no fix-credit either.

classifyOne (`src/lib/prior_findings.ts`) steps: file gone at HEAD
→ fixed; line beyond EOF → fixed; diff touched ±5 near the anchor →
not-verifiable; else still-open. An in-place fix whose hunk lands
outside the ±5 window or that keeps the line count stable is
invisible to every step.

## Scope

1. **Anchor-window comparison** (`classifyOne`, between the
   current steps 2 and 3). When the file and line still exist at
   HEAD, read the ±5-line window around the anchor from
   `git show <previousHeadSha>:<path>` and from HEAD. Windows
   differ → the code at the anchor changed since the prior review:
   classify **fixed** with rationale
   `code at <path>:<line> changed between <prev> and HEAD`.
   Windows identical → keep "still-open" (the concern's code shape
   is genuinely untouched). `previousHeadSha` absent → skip the
   step (current behavior).
2. **Ledger-side anchor hash** (optional, second commit): stamp an
   `anchor_context_sha` (hash of the ±5 window) on each posted
   finding at write time. The classifier prefers the stored hash
   (no prev-head git call needed) and falls back to git when
   absent. Back-compat: old ledgers have no field.
3. **Status set stays at three** (fixed / still-open /
   not-verifiable). A fourth "changed" bucket is deliberately not
   added — the narrator's triage line and checklist row both render
   three buckets, and "changed at anchor" is the honest definition
   of fixed for a review-delta tracker.

## Non-goals

- No LLM re-judging of seeded findings (the classification stays
  mechanical and free).
- No change to the seeder's newest-readable-ledger contract
  (landed with the 2026-09-16 review fixes).

## Acceptance

- Seeded fixture where the anchor line survives but its ±5 window
  differs between prev and HEAD → "fixed", rationale names the
  window change.
- Fixture with an identical window → still "still-open".
- The b96692f shape (workflow.ts:923 vs c227050) classifies fixed
  in a replay.
