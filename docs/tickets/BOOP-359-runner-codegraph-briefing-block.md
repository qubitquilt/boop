# BOOP-359: runner — graph briefing block in expert + narrator prompts

## Goal

Let every expert and the narrator see the structural context of
the changed code — callers, callees, blast radius — without
spending the run's tool budget discovering it one file at a time.

## Background

`git_diff` is hard-scoped to the review range
(`security.ts:reviewRange`, consumed at `tools.ts:456`), `read_file`
caps at 20 KB (`tools.ts:61`), and the agent loop is capped at 25
steps / 400k tokens. So an expert asking "who else calls the
function this PR just changed" has to guess file paths and read
its way there — usually running out of budget before it arrives.

That blind spot is visible in the catalog. `cross-module-coupling`,
`api-surface`, `composition-tests`, and `test-gap-taxonomy` all
reason about callers and blast radius, and
`review/_contract.md` scopes every skill to "the changed code and
its immediate callers" — which the runner currently cannot show
them. This ticket closes that.

The briefing is **mechanical**: a bounded set of CLI calls scoped
to the changed files, no LLM call. It is the cheap half of the
capability. The agent-driven half is BOOP-360.

The cost that matters here is not indexing — measured at ~0.6
ms/file (BOOP-358) — it is **context**. Every `explore` /
`callers` / `callees` response is dense verbatim source, and this
block is prepended to all three expert prompts plus the narrator's.
That is why it is capped at ~4 KB and rendered as counts and
paths, not source dumps: the graph's job here is to tell the model
*where to look*, and `read_file` / BOOP-360's `code_graph` fetch
the actual code.

## Scope

1. **`lib/codegraph.ts`** — the CLI wrapper. `codegraph sync`
   (the index moves from base to head first), then a bounded set
   of `explore` / `callers` / `callees` / `impact` calls scoped
   to `git diff --name-only` over the review range. Route every
   call through `deps.execFile` with a per-call timeout and an
   output cap, so tests can stub it and a hung binary cannot eat
   the Job. Reuse the `capsForDeps` shape from `tools.ts` rather
   than inventing a second knob set.
2. **Skip when there is no index.** No `.codegraph/` → return
   null, log once, render nothing. This is the common case for
   every repo onboarded before BOOP-358 and must stay silent.
3. **New `code-graph` sub-stage**, inserted between `walkthrough`
   and `classify` in `REVIEW_SUB_STAGES`
   (`apps/runner/src/lib/workflow.ts:231-364`). Before `classify`
   on purpose: seeing the changed symbols' call edges makes the
   skill ranking better, and it is the one place a graph is worth
   influencing. Use `walkthrough` (declaration `workflow.ts:244`,
   gate + run at `workflow.ts:1104-1123`) as the template — it is
   the minimal sub-stage shape. `statusStage` MUST be `null`
   (QUB-93; asserted in `workflow.test.ts:132`).
4. **State + ctx.** `state.codeGraphBriefing` (`types.ts`, next
   to `state.prNarrative` at `:410`) and `ctx.codeGraphBlock`
   (`types.ts`, next to `ctx.prNarrativeBlock` at `:150`). Set the
   ctx field in the sub-stage's `run`, exactly as
   `prNarrativeSubStage` does at `workflow.ts:1101`.
5. **Inject into both prompts.**
   - Experts: `buildExpertPrompt`, `experts.ts:282-286` — the
     conditional `prNarrativeBlock` block is the precedent to copy.
   - Narrator: `openrouter/prompt.ts:616-628`, between the PR
     narrative block and the coverage-gaps block, plus the ctx
     copy in `narrateSubStage` (`workflow.ts:1831`) — the comment
     there explains why spreading is mandatory.
   - Render it compactly: changed symbols with caller counts, the
     few hottest blast-radius paths, and affected test files. Cap
     hard (~4 KB) and render **counts and paths, not source** —
     the block is multiplied by the dispatch width (three expert
     prompts plus the narrator's), so its token cost is the
     single most important number in this ticket. The graph says
     *where to look*; `read_file` and BOOP-360 fetch the code.
6. **Gate on the `code_graph` feature flag** via the existing
   `isEnabled` (`lib/flags.ts:45`) against
   `BOOP_FEATURE_FLAGS_JSON`. The flag system already supports
   per-tenant enable plus `rollout_pct` bucketing, which is
   exactly the rollout lever this needs.
7. **Checklist row** — add a `case` to `checklistUpdatesForStage`
   (`workflow.ts:379`); the `default` branch at `:493` returns
   `{}`, so without a case the stage is invisible in the status
   thread.

## Non-goals

- The `code_graph` agent tool. That is BOOP-360.
- Feeding affected tests into `<available-tests>`. BOOP-361.
- Any history/blame context. Separate ticket; do not fold it in.
- Retrying or repairing a missing index from the review path.

## Acceptance

- Sibling test for `lib/codegraph.ts` (the repo's one-test-per-
  module convention; `prompt_parts.ts` and `slots.ts` are the
  known gaps BOOP-327 is closing — do not add a third).
- Workflow test: sub-stage runs between walkthrough and classify,
  sets `ctx.codeGraphBlock`, and renders nothing when the index
  is absent.
- Prompt-builder tests: a briefing renders in both the expert and
  narrator prompts; an absent briefing produces a byte-identical
  prompt to today.
- Flag off → sub-stage no-ops and the prompt is byte-identical.
- Shadow-mode run on a real repo: the briefing block is populated
  and the flag is still off, with the block's token cost recorded
  in the PR body before Phase 2 turns it on.

## Status: shipped

Merged to main via PR #367 (`9760cd5`) — the wave is landed.

`lib/codegraph.ts` (`buildCodeGraphBriefing`), the `code-graph`
sub-stage between walkthrough and classify, `ctx.codeGraphBlock`,
and injection into both prompt builders.

### The gate is unconditional — on purpose

`codeGraphGate` always returns `ok: true`, and the stage decides
in `run`. This is not a simplification: **a gate that returns
`ok: false` does not skip a stage in this orchestrator.**
`onGateFailure` sets `state.parseFailed` and short-circuits the
whole run. An optional stage therefore cannot express "off"
through its gate. The first implementation gated on the flag and
failed 48 workflow tests, all of them reporting
`failureReason: 'code_graph flag off'` where a summary-parse
failure was expected.

### Rendered shape, and why it is counts-and-paths

```
<code-graph>
Structural context for the changed files (base-ref index, 495 files).
Counts and paths only — no source. Use read_file or the code_graph
tool to read anything shown here.
Changed files in this PR: 3; 1 changed file(s) had no matching symbol.
  - git (apps/runner/src/lib/git.ts:117) — 2 callers:
    apps/runner/src/lib/workflow.ts, apps/runner/src/lib/init_mode.ts;
    4 callees
</code-graph>
```

No fenced blocks by construction, which the test asserts directly
(`doesNotMatch(/```/)`) — that is the property that keeps the
block from becoming a second diff.

### Cost, which is the number this ticket is really about

The block is prepended to **three expert prompts plus the
narrator's**, so 4 KB here is ~16 KB per run before any expert has
reasoned about anything. Hence: a 4 KB hard cap, 12 symbols max,
4 caller paths per symbol with an explicit `(+N more)`, and a
truncation notice that reserves its own bytes so the closed form
always fits (an earlier version overran the cap by 1 byte — the
notice length was not subtracted).

Measured on a real 495-file index: briefing renders in **385 bytes**
for a 3-file diff. A warmed query is 0.14–0.32 s, so the
wall-clock cost of the whole sub-stage is well under a second.

### Remaining unknowns

- **Symbol discovery is an approximation.** The graph is queried by
  name; the diff gives paths. The bridge is the basename minus
  extension, which is the conventional name for what a file
  defines but not always true. A miss costs one empty lookup. On the
  3-file verification diff, 1 of 2 candidates did not resolve.
  Worth revisiting if shadow runs show sparse coverage.
- **Shadow-mode token cost is not yet measured.** The
  `state.codeGraphBriefing` stats (symbols, unresolved, bytes) are
  logged per run, so Phase 2 can read them off real runs.

## Related

- BOOP-357/337 (binary + index) — prerequisites.
- BOOP-318 (expert prior context) — the same injection pattern,
  and the same "experts re-walk settled ground" waste this
  reduces.
- BOOP-292 (skills + dynamic registry) — why a structural
  briefing improves the classifier's ranking.
