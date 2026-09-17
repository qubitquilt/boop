# BOOP-320: runner — challenge→refine loop stops on no-progress passes

## Goal

Stop the validator challenge→refine loop when a pass produces no
state change: a verdict set identical to the previous pass, or a
refine re-pass that re-ran zero experts, must end the loop instead
of funding another pass.

## Background

The 2026-09-17 retro of higharc/canon#5 (run `059ba278`) measured
two wasted LLM calls in one run:

- Pass 1: confirmed 5, revised 1 (rulesvc, optional → follow-up).
  Pass 2: confirmed 6, revised **the same finding the same way** —
  the revision annotation was appended into the finding body a
  second time ("(severity revised by challenge pass: optional →
  follow-up …)"). The loop's existing "nothing changed" check
  evidently compares something that a repeat-revision still
  perturbs.
- The refine re-pass between the passes dispatched
  `coupled-invariants`, which was snapshot-skipped — zero fresh
  work — yet counted as a merged pass and justified pass 2.

## Scope

1. **Verdict signature** (`metaReviewSubStage`): fingerprint each
   pass as the ordered set of (finding id, verdict, applied
   severity). If the signature equals the previous pass's, stop —
   the loop already has a no-change check; fix what it compares so
   a repeat revision of the same finding does not read as change.
2. **applyVerdicts annotation is replace, not append**
   (`validate.ts`): the "(severity revised by challenge pass: …)"
   body annotation must overwrite any previous one, so a
   re-revision is observable as no-change rather than as new text.
3. **Skipped re-pass is not progress**: when the refine re-pass's
   runExperts reports zero fresh runs (every affected expert
   snapshot-skipped), log `re-pass skipped (no fresh work)`, skip
   the merge, and do not spend the next validator pass on it.
   (The merge-side bugs in that path are BOOP-319.)

## Non-goals

- No change to `metaReviewPasses` defaults or the fail-forward
  contract (validator failure still confirms everything).
- No change to the kill filter or the dispatch snapshot.

## Acceptance

- Seeded validator that revises the same finding identically in
  pass 1 and pass 2: the loop stops after pass 1's refine, one
  validator call saved.
- Seeded refine re-pass with a snapshot-skipped expert: log line
  present, pass 2 not spent, final verdicts identical to pass 1.
- A genuinely new revision in pass 2 still loops (existing
  behavior preserved — test both directions).
