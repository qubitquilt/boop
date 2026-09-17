# BOOP-330: runner — the TL;DR's severity claims must derive from the findings ledger

## Goal

The posted summary's TL;DR and confidence header can never claim
a different severity picture than `findings.json` records. Today
the reconciler patches only the `## Findings` table; the TL;DR
prose is out of its scope, and the gap ships to the PR.

## Background

The 2026-09-17 retro of the last ten review runs caught it on
higharc/canon#5 (head sha `e7a4e3f`):

- The TL;DR says "Two blocking bugs survive the pass, both
  silent: compile supersede … and tenant-wide /stats reports
  stale chunk embeddings as a constant 0."
- The ledger (`findings.json`) has ONE blocking (the supersede
  finding); the /stats finding is `follow-up`
  (`scenario-walk-2`).
- The same /stats finding is named as blocking again in the
  "Inline comments" paragraph and has no table row at all.

A maintainer reading the header (`🚨 Confidence: low — Blocking
finding(s) present, not safe to merge`) gets a two-bug story the
ledger contradicts. `summary_reconcile.ts` deliberately leaves
the TL;DR untouched ("prose outside the table … out of scope") —
the choice that made boop-210-5's table honest left the prose
dishonest.

## Scope

1. **Parse the claims**: after the reconciler's table pass,
   extract from the TL;DR (and the confidence header) the
   blocking count and any finding the prose names as blocking.
2. **Fix the count**: a numeric claim that disagrees with the
   canonical blocking count is rewritten via a narrow,
   audited substitution ("two blocking bugs" → "one blocking
   bug") — the only prose the gate is allowed to touch. When the
   count agrees, nothing is rewritten.
3. **Fix the named-but-untabled blocking finding**: prose that
   names a canonical blocking finding with no table row gets the
   row appended (id, severity tag, path:line from the ledger) —
   the inverse of the reconciler's phantom rule, justified
   because blocking rows are the merge gate, not a prose choice.
4. **Fail loud**: a mismatch the narrow rewrite cannot fix (e.g.
   the prose names a finding that does not exist canonically)
   lands in `coverage.gaps` and the run log; the summary still
   posts (BOOP-303 remains the failure fallback), but the gap is
   visible to the operator.
5. **Confidence header check**: the header's blocking presence
   ("Blocking finding(s) present") must match the canonical
   blocking count; rewrite or downgrade it the same way.

## Non-goals

- No free-form TL;DR rewriting (stylistic or factual prose beyond
  the numeric severity claim stays the narrator's).
- No change to the reconciler's phantom rule for non-blocking
  findings (narrator folds of follow-ups stay prose choices).
- No new LLM call (the gate is mechanical).

## Acceptance

- Seeded summary claiming two blockings against one canonical:
  the posted TL;DR says one, the table carries both the original
  and the appended row, and the coverage gap is empty.
- Seeded summary naming a canonical blocking finding with no
  table row: the row is appended; the inline comments paragraph
  is untouched.
- The `e7a4e3f` replay shape: TL;DR "one blocking", /stats row
  present as follow-up, header matches.
- The eight glm-5.3-run summaries from the retro window re-render
  byte-identical (the gate changes nothing when data agrees).

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `summary_reconcile.ts` (the table pass this extends),
  BOOP-319 (the posted-vs-comment contract), BOOP-332 (the
  overflow section for untabled findings — blocking ones route
  here first), BOOP-333 (the render lint that catches the
  residual shapes).
