# BOOP-305: runner — retry brittle LLM calls (classifier, error-handling expert)

> **Closed as superseded by BOOP-307** (bookkeeping only, backlog triage
> wave): the SDK-native retry path landed in BOOP-307 — the runner now
> passes `retries` + `retryCodes` on the per-call `RequestOptions`
> (`apps/runner/src/lib/openrouter/sdk.ts`) and the manual retry loop this
> ticket would have built is deleted (see sdk.ts BOOP-307 note). No further
> work here.

## Goal

Close the two LLM-call reliability gaps the 2026-09-04 review-all
audit surfaced. Both failures silently degrade review quality: a
failed classifier drops the PR into the "unknown" pool (weakest
expert set, no correctness lens on bug-fix PRs), and a failed expert
is skipped without a replacement lens.

## Background

Audit of 18 runs / 17 PRs (`~/.boop/reviews/higharc-product/`):

- Classifier: minimax-m3 intermittently returns reasoning-only
  output with no assistant text (`classify: llm call failed;
  defaulting to unknown` on PR 24003; PR 23921 also landed on
  "unknown"/low confidence). One 30s attempt, no retry, no model
  fallback.
- error-handling expert: `OpenRouter completion failed: Response
  failed` on PRs 23736 and 23997 (3 attempts each, then the expert
  is skipped; visible only in expert-failures.json and a
  coverage.json gap).

## Scope

1. Classifier (`src/lib/classify.ts`): on empty/failed assistant
   text, retry once with a second model (e.g. the walkthrough
   model) before the "unknown" fallback. Also investigate whether
   minimax-m3's reasoning channel swallows the content — a
   reasoning-extraction fallback may fix it without a retry.
2. Dispatch (`src/lib/experts.ts`): when an expert fails after
   retries, re-run that lens with a fallback model instead of
   silently shrinking the pool. Keep the partial-failure contract
   (one expert failing must never abort the run).
3. Both paths log the fallback decision with model + attempt so
   run.jsonl shows why the pool changed.

## Non-goals

- No change to the STE polisher's consecutive-failure stop (that
  policy is deliberate; see `ste-lint-runner.ts`).
- No cross-call retry budget changes.

## Acceptance

- A seeded empty-classifier response produces a classified PR type
  in tests (no "unknown" fallback).
- A seeded expert failure produces findings from the fallback
  model's lens in tests.
- Coverage.json gaps for retried experts disappear in the seeded
  scenario.
