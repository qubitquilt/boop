# BOOP-303: future — templated TL;DR fallback for narrator failures

## Goal

When the narrator LLM fails (empty assistant text, model
timeout, parse error), the Boop review still posts a
summary comment — but the body is just a "next step" line
plus the raw findings table. The PR author gets no
narrative. The confidence lands at `low` even though the
expert findings are usually valid (the PR-221 review hit
this; see `docs/retros/2026-08-31-pr221-7031b93.md`).

A templated fallback renders a structured TL;DR from the
expert output without an LLM call: per-finding severity
counts, top three findings by severity, a list of blocking
findings first, and the standard "this was a degraded run"
disclaimer. The post still lands; the user still gets
prose.

## Status

Out of scope for the current stack. Tracks the
PR-221 review follow-up.

## Sketch

- 303a: introduce `renderFallbackSummary(state, findings)`
  in `apps/receiver/internal/webhook/findings.go` (or a
  new `apps/receiver/internal/narrate/fallback.go`). The
  function takes the run state (with `findings`,
  `lensTelemetry`, `expertFailures`) and emits a
  structured markdown block. No LLM call.
- 303b: wire into `narrate.go` (or wherever the
  summary-posting happens). If the narrator's empty-text
  recovery path runs (`parseFailed: true` or empty
  assistant text), swap the empty `=== SUMMARY ===` body
  with the fallback before posting.
- 303c: mark the post as `low` confidence + add a
  `degraded=true` flag to the `runs.summary_degraded`
  column (new migration). The dashboard's run list shows
  a "degraded narrative" badge so an operator can
  distinguish a real finding-set from a fallback post.
- 303d: tests. Verify the fallback renders without an
  LLM call (the runner's openrouter SDK is never
  invoked). Verify the degraded badge appears on the
  run list. Verify a successful narrator still produces
  the normal summary (no regression).

## Depends on

- BOOP-288 (legacy dashboard removal; the `runs` table
  schema is settled by then).

## Risk

The fallback must not overstate confidence. Phrasing like
"BoopPr found these issues" must change to "BoopPr ran
in degraded mode; the model failed to produce prose; the
following findings came directly from the expert stage
and are not summarised." Otherwise operators would treat
degraded posts as authoritative.

The fallback should NOT include language that re-states a
finding's body — that risks the model-style prose the
degraded path is trying to avoid. Stick to structured
counts + a list of finding titles + paths.

## Note

Consider gating this on a `narrator_enabled` feature flag
rather than a hard swap. A future ticket can add
"operator can opt out of the fallback and require a real
narrator run" via the `feature_flags` table BOOP-287
introduces.