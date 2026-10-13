# BOOP-422: runner — a re-review can dispatch zero experts and post the zero-findings placeholder

> Renumbered from BOOP-371 (2026-10-13, off the 371–374 collision; see the numbering note in README.md): the number collided with the landed PR-entity wave ticket of the same number. The PR-entity numbers win, per the repo renumbering precedent (`eda9332`).

## Goal

A review whose diff is non-empty must never post the
zero-findings placeholder as if the experts had run. A run
that dispatches zero experts with zero failures must mark
itself degraded (QUB-1 contract extension) or fail loudly —
and the dispatch path must leave enough evidence to say why
it dispatched nothing.

## Background

The qubitquilt/boop#377 re-review of `67cf383` (job
`boop-qubitquilt-boop-377-67cf383`, review #3, 2026-10-11
14:48:01–14:48:35 UTC, 33s wall) posted:

> ⚠️ **Confidence: medium** — No blocking issues found. The
> diff is small and well-scoped; the multi-expert review did
> not flag anything actionable.

That body is `PLACEHOLDER_NARRATE_SUMMARY` verbatim
(`apps/runner/src/lib/experts.ts:1047`). The delta it
reviewed (`6af6b03...67cf383`) contains a real code change
(the `newTenantOnly` rename) that no expert ever examined.

Evidence trail (DB rows survive the GC'd Jobs; `run_stages`,
`lens_telemetry`, `artifacts` for the run id):

- **Stage waterfall ran to completion**: handshake → fetch
  (16s) → sniff (12s) → summary → inlines → cleanup. Exit 0,
  `status=succeeded`, backoffLimit 0, one pod, zero restarts.
- **The walkthrough ran**: one OpenRouter prompt+response
  pair (z-ai/glm-5.3-flash), two `run_command` tool calls,
  and the synthetic `orchestrator` lens row (11,381 in /
  1,413 out, 4 steps). That row aggregates the
  walkthrough + classify + narrate telemetry with the model
  taken narrate → walkthrough → classify
  (`buildOrchestratorLensRow`, `apps/runner/src/index.ts:655-691`), so its
  presence is not itself a dispatch signal — the evidence
  for "no experts" is the absent expert prompt artifacts and
  the absent expert/`decisions:*` lens rows.
- **No classify artifact, no expert prompt artifacts, no
  expert lens rows, no `decisions:*` lens rows.**
- The narrate stage took the zero-findings placeholder
  branch (`apps/runner/src/lib/workflow.ts:2165-2186`); the clean variant
  returns confidence `high` (`apps/runner/src/lib/experts.ts:1135-1144`), and
  the degraded-classifier cap (`apps/runner/src/lib/workflow.ts:2343-2345`)
  downgraded it to `medium`. So `state.classifierDegraded`
  was true without any classify LLM call in the artifact
  trail.
- The STE polisher then ran over the placeholder (second
  prompt+response pair; semicolon → period) and preserved
  `medium`.

The sibling re-review of `6af6b03` 11 minutes earlier was a
real review (narrator agent, 178K input tokens, 4 findings,
high confidence), so this is not systematic for re-reviews —
some condition in this run's classify/dispatch sub-stages
produced a silent empty audit.

Suspects, in order of fit (the sub-stage logs that would
close this are lost — BOOP-424):

1. **`defaultClassify` early exit → `unknownClassification`**
   (`apps/runner/src/lib/classify.ts:246-318`): no diff fingerprint, decisions
   disabled (`isDecisionEnabled("pr_type")` false), the
   decision call failed, or the answer fell below threshold.
   Every exit is silent by design and none pushes a
   `decisions:pr_type` lens row (only the success path does,
   `apps/runner/src/lib/classify.ts:316`) — the DB cannot distinguish them, and
   `unknown` ⇒ `classifierDegraded` ⇒ the medium cap.
2. **Empty dispatch panel with zero failures**: `pickExperts`
   filters the ranked/default pool through `isDispatchable`
   (`apps/runner/src/lib/experts/registry.ts:119`), and an empty selection flows into
   `runExperts` as "zero experts, zero failed" — which the
   placeholder treats as a *real approval* (clean variant).
   The Job's `BOOP_SKILLS_JSON` carried a valid 5-skill
   resolved set, so the binding itself would have to have
   failed at runtime.
3. **Sub-workflow resume-skip** (`apps/runner/src/lib/workflow.ts:737-747`) —
   ruled out for this run (reaction mode ⇒ no status comment
   ⇒ empty workflow state), listed so it is not re-chased.

The failure compounds BOOP-368's lesson from the other
direction: there the delta was empty; here the delta was
real and the audit was empty. Both post a confident-looking
"no issues" over content nobody reviewed.

## Scope

1. Runner (the invariant): zero experts dispatched with zero
   failed experts on a non-empty diff is NOT a clean
   approval. The placeholder must take the degraded shape —
   name the condition ("no experts were dispatched"), set
   confidence `low`, and carry the same
   `boop-review-degraded` marker BOOP-368 introduces so the
   receiver will not anchor the delta on it.
2. Runner: classify early exits must be observable — push a
   `decisions:pr_type` lens row (or an equivalent audit row)
   with the exit reason on every path, not only on success,
   so the run detail page answers "why did the panel come up
   empty" without pod logs.
3. Runner: the empty panel must be logged where the filter
   outcome is visible — `runExperts` only receives final
   names, so the log belongs in `dispatchSubStage` (or
   `pickExperts`, `apps/runner/src/lib/experts.ts:222-236`,
   `apps/runner/src/lib/workflow.ts:1433-1449`): when the picked panel is empty
   after filtering (`names.length === 0`), log the
   classifier's raw names and the post-filter outcome.
4. Root-cause the actual mechanism once BOOP-424 restores
   sub-stage logs: re-trigger a same-shape re-review and
   confirm which suspect fired. The fix in 1 is correct
   regardless, but the mechanism decides whether classify
   needs its own repair.
5. Docs in the same commit: `docs/runner.md`'s QUB-1
   confidence contract gains the zero-dispatch row.

## Non-goals

- No change to `CountPriorReviews` or the delta anchoring —
  that is BOOP-368's surface.
- No change to the STE polisher loop; it correctly refused
  to invent findings.
- No redesign of the Decisions API client; the early exits
  are deliberate, they just must be visible.

## Acceptance

- A re-review whose experts dispatch zero (forced via a test
  override) on a non-empty diff posts the degraded variant:
  confidence `low`, the marker present, the body says the
  audit did not run.
- Every classify early exit produces a lens/audit row with
  its reason.
- `pnpm test` (runner) passes; the placeholder tests in
  `experts.test.ts` cover the new variant.

## Risk

Low on the code, high on the diagnosis: the invariant fix is
small, but confirming the mechanism needs BOOP-424's logs
first. The confidence downgrade makes honest runs (genuinely
clean, panel dispatched) unchanged — they dispatch experts,
so the new branch never fires.

## Related

- BOOP-368 — the empty-delta half of the same
  "confident-looking no-issues over unreviewed content"
  family; shares the degraded-summary marker.
- BOOP-424 — the log truncation that hides sub-stage
  behavior; investigate this ticket after it lands.
- BOOP-369 — the telemetry half; this run's empty-model
  aggregate POST is also its evidence.
- BOOP-305 — expert-failure fallbacks; the zero-dispatch
  case falls between its failure shapes today.
