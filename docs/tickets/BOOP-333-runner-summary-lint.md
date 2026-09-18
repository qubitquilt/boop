# BOOP-333: runner — pre-post summary lint (empty code spans, orphan ids, husked prose)

## Goal

No summary ships with the mechanical husks the last two runs
shipped: empty code spans, empty parentheses where a stripped
reference used to be, and finding ids referenced in prose with no
table row. The lint runs inside `postReview` before any GitHub
call.

## Background

The 2026-09-17 retro of the last ten review runs found the husks
on both glm-5.3-flash runs — canon#5 (`e7a4e3f`, 5 empty spans:
"Supersede itself (``) is append-only", "StaleNodes merge
semantics (``) handle both paths", …) and boop#233 (`937dac9`:
"would shadow any tenant ever slugged legacy ()", "treats an
unparsable prior value as no prior row ()"). The eight glm-5.3
runs in the same window were clean.

Root shape: `dropUnreferencedPathLineRefs`
(`github/comments.ts:550`) strips every `path:line` token the
inline set doesn't back — including tokens the narrator wove into
prose — and leaves the surrounding punctuation. The narrate stage
also writes finding ids (B2, F5) into prose; when its table row
for that id is dropped, the prose reference dangles. The
reconciler catches table-cell empties (boop-210-5) but nothing
catches prose husks, and the artifact shows `parseFailed: false`
either way.

## Scope

1. **Lint pass** (new `summary_lint.ts`, called from `postReview`
   before `dropUnreferencedPathLineRefs` so the fix happens before
   stripping, not after):
   - Empty code spans (``` `` `` / ``` ```` ``) and empty
     parentheses-become-husks (`( )`, `()` after a stripped
     backticked ref) → restore the reference from the ledger when
     the intent is unambiguous (exactly one canonical finding
     shares the sentence's context), else strip the husk and its
     dangling punctuation.
   - Prose references to finding ids with no table row → rewrite
     to the finding's title fragment or drop the reference; never
     leave a dangling id.
   - Broken table shapes the reconciler does not already catch
     (row count ≠ ledger rows is BOOP-330's concern; here only
     malformed rows: missing separators, unclosed cells).
2. **Fail loud**: an unrepairable lint hit logs to the run log
   and `coverage.gaps`; the summary still posts (narrator failure
   keeps its own path) but the gap is visible.
3. **Lint report**: the run's artifact carries the lint findings
   (hit count, samples) so the dashboard can graph lint rate per
   model — the retro suspects the flash narrator, not proven.

## Non-goals

- No prose rewriting beyond husk repair and id-reference
  resolution (TL;DR severity claims are BOOP-330).
- No change to `dropUnreferencedPathLineRefs`'s matching rules
  (the lint repairs around them).
- No new LLM call.

## Acceptance

- Seeded body with the `e7a4e3f` husks ("(``)" twice, "()" twice,
  one more) posts clean: spans restored from the ledger or the
  husks and punctuation gone.
- Seeded body with an orphan "B2" prose reference and no B2 row:
  reference resolved or dropped; no dangling id ships.
- The `937dac9` replay shape: "slugged legacy ()" and "no prior
  row ()" repaired or removed.
- Lint report present in the artifact; clean summaries pass
  untouched (the eight glm-5.3 re-renders stay byte-identical).

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `github/comments.ts` `dropUnreferencedPathLineRefs` (the
  stripper the husks come from), `summary_reconcile.ts` (the
  table-cell fixes this complements), BOOP-303 (the fallback
  body when narration fails), BOOP-330 (the prose-consistency
  gate this renders behind).
