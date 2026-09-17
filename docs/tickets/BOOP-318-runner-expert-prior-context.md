# BOOP-318: runner — thread seeded prior adjudications into expert prompts

## Goal

Let the experts see what prior runs already adjudicated, so a
re-review stops re-deriving known ground. The local seeder feeds
only the narrator's triage block today; the three experts still
re-walk everything from scratch, including non-issues the ledger
already records as verified.

## Background

Same audit as BOOP-317 (qubitquilt/boop#233, b96692f run): the
seeder classified 17 prior findings in one mechanical pass (zero
LLM cost) — but the dispatch stage then spent the run's ~12.5 min
and full token budget re-walking. Concrete duplicate work visible
in the posted comment: the api-surface and cross-module-coupling
experts re-verified the field-name sync pin and the import-layer
acyclicity that the prior run's `cmc-nonissue-fieldname-pairing`
entry had already recorded as explicitly verified. Both entries sit
in the seeded ledger; no consumer read them as "already settled".

`state.priorFindings` is populated by the prior-findings sub-stage
(seeded or fetched) but only `narrateSubStage` consumes it — the
expert prompt builder never sees it.

## Scope

1. **Expert-visible ctx** (`workflow.ts` dispatch, same pattern the
   narrate stage uses for walkthrough/findings): copy
   `state.priorFindings` onto the ctx the expert prompt builder
   reads.
2. **Compact adjudication block** (`openrouter/prompt.ts` expert
   prompt): when prior adjudications exist, render one line per
   finding — `id · status · one-line verdict` — capped (e.g. 20
   rows, longest bodies truncated), plus the instruction:
   prior runs already adjudicated these; cite or spot-check, do
   not re-derive from scratch. Entries with severity info /
   verified-non-issue phrasing surface as "already verified".
3. **Context, not a denylist**: the block must never suppress a
   NEW finding at a previously-flagged location. Experts keep
   full freedom to re-flag changed code; the block only names
   what is already settled.
4. **Budget honesty**: no extra tool budget is granted for
   re-verification of prior-verified ground — the prompt says the
   citation path is preferred.

## Non-goals

- Narrator behavior is unchanged (within-run narrator waste is
  BOOP-316's scope).
- No cross-run memory beyond the existing findings ledger (open
  leads that died on tool budget are a separate idea, not scoped
  here).
- The receiver-fed path (`fetchPriorFindings`) gets the same block
  for free via the same state field; no receiver changes.

## Acceptance

- Prompt-builder test: seeded state renders the adjudication block
  with statuses; empty state renders nothing (byte-identical to
  today).
- Prompt-builder test: a verified-info entry renders with its
  "already verified" marker.
- Live spot check on the next re-review of a long-lived PR: the
  streams digest shows expert tool calls against prior-verified
  ground reduced vs the b96692f run, and no prior finding
  re-posted verbatim.
