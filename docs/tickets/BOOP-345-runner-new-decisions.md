# BOOP-345: runner — new decisions (default-off)  — **LANDED**

## Goal

Add six decisions the pipeline does not make today. Each one
changes what a review does, so each ships dark behind its own
switch; enabling one is a Job env var, not a code change.

## Background

BOOP-341 through BOOP-344 replace parsing. They are
like-for-like: the same questions, asked through a cheaper and
more reliable transport. This ticket is different. Each decision
below is new behaviour with a new failure mode, and the honest
posture for new behaviour on a quality product is a switch that
defaults off — the same posture `BOOP_VALIDATE_ENABLED=0` and
`BOOP_STE_LINT_ENABLED=0` already take.

Two of the six have a measured justification:

- The STE polisher loop stops on a violation **count**
  (`countDrift`, `ste-lint-runner.ts:115`) and a char-diff
  plateau. A count falling is not the same as the draft getting
  better, and **meaning drift is the real risk of a
  text-rewriting polisher and nothing checks it at all**. The
  2026-09-17 canon#5 run shipped a two-iteration small-drift
  loop that ended at the same drift it started with; BOOP-322
  capped the budget but did not look at what the rewrite said.
- `classifyPriorFindings` (`prior_findings.ts:272`) is
  mechanical by design and says so (`:262-271`). Its
  `not-verifiable` bucket is the honest answer to "I cannot
  tell from git alone" — which is also the answer to "this fix
  does not address the finding it claims to fix".

## Scope

1. **Complexity → tier** (`score` 0–5, over the existing
   `DiffFingerprint`). `dispatchCeiling()`
   (`experts/registry.ts:93`) returns a static
   `MAX_DISPATCH_SKILLS = 3` when no tenant quota is bound. The
   score picks the ceiling and, through `agents_config.ts`'s
   existing precedence (`agents_config.ts:489-516`), the model
   tier. A tenant quota still wins — this never overrides
   `BOOP_SKILLS_JSON`.

2. **Bot / dependency-bump gate** (`noul` over the
   fingerprint): "is this change purely mechanical — lockfile,
   generated code, version bump?". True short-circuits dispatch
   to walkthrough-only with no experts. The largest cost lever
   in the pipeline and the largest quality risk in this ticket.

3. **Secret-in-diff guardrail** (`noul` per finding body,
   inside `postReview` before any GitHub call): does this body
   quote a credential? Above threshold the body is redacted and
   the run records a coverage gap. Nothing today stops an expert
   from copying a key it read out of the diff into a posted
   comment. The review still posts — redaction, not a failure.

4. **STE polisher drift + meaning** (`ste-lint-runner.ts`). A
   `score` 0–10 "how much did this draft improve" ends the loop
   in place of the char-diff heuristic, and a `noul` "does this
   draft still make the same claims as the input draft?" runs
   per iteration. A failing meaning noul keeps the prior draft
   — the same contract the parse-failure path already uses
   (`:337`).

5. **Prior-findings credit** (`prior_findings.ts:272`). The
   `noul` upgrades `not-verifiable` to a real verdict. `fixed`
   and `still-open` stay mechanical — git can answer those.

6. **Summary attribution drift** (`summary_reconcile.ts:444`).
   The reconciler patches rows against the findings ledger and
   cannot catch a narrator that **misattributes** a finding to
   the wrong id — only one that omits it. One `noul` per row
   closes that gap.

7. **Switches** — each decision reads `BOOP_DECISION_<NAME>`
   through `policy.ts`. Unset means off. With a switch off, no
   request is issued and the stage behaves exactly as it does
   today. Document every knob in `docs/runner.md` and
   `apps/runner/README.md`, beside `BOOP_STE_LINT_ENABLED`.

8. **Tests** — one per decision asserting the off path issues no
   request and returns today's output.

## Non-goals

- No ticket in this set changes a default to on. Enabling
  decision 2 or 3 needs its own measurement on real PRs first.
- No tenant-level override of the switches.
- No new dashboard panel. The per-decision lens rows from
  BOOP-341 are the measurement surface.
- No change to `PR_TYPES`, the dispatch mapping, or the
  validator's fail-forward contract.

## Acceptance

- With every `BOOP_DECISION_*` unset, a full run issues zero
  decision requests beyond BOOP-342/338's and every stage's
  output is identical to today.
- Each of the six, with its switch on, issues exactly one
  request per decision point and its lens row appears on the
  dashboard.
- A failing meaning noul in decision 4 returns the prior draft,
  never the rewritten one, and the iteration still counts
  against the budget as the parse-failure path does.
- A high noul in decision 3 redacts the body, records a
  coverage gap, and the review still posts.
- `BOOP_DECISION_COMPLEXITY=1` with a tenant
  `BOOP_SKILLS_JSON` quota bound: the quota still wins.
- A credential-shaped string in a finding body is redacted in
  the posted comment and the unredacted text appears only in the
  run log.
- `pnpm --filter boop-runner test` and `pnpm typecheck` green.

## Related

- BOOP-341 (the client these call).
- BOOP-292 (tier quota, which decision 1 must not override),
  BOOP-317 (prior-findings fix credit, which decision 5 makes
  measurable), BOOP-322 (polisher budget), BOOP-303 (narrator
  failure fallback).

## Depends on

- BOOP-341.

## Shipped as

`lib/decisions/new.ts`. Wired: complexity → tier and the mechanical
gate in `dispatchSubStage`, the credential guardrail in
`inlinesStage`, meaning drift in the STE polisher loop, prior-findings
credit in `classifyPriorFindings`, attribution after
`reconcileSummary`. All seven names default off in `policy.ts`;
`decisions.new.test.ts` (24 tests) asserts that a run with every
switch unset issues zero requests.

Two notes on the wiring. The mechanical gate reads the diff
fingerprint itself rather than inheriting the classifier's, because
the classifier does not persist it — and that read is behind the
switch, so a run with the decision off pays nothing. Mismatched
summary rows are logged, not patched: the inline comment is the
finding's canonical home, so rewriting prose to match would
diverge from it.
