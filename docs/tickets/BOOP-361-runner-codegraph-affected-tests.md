# BOOP-361: runner — graph-derived affected tests feed `<available-tests>`

## Goal

Tell the narrator which tests a change actually affects, instead
of listing whatever `.boop/setup.yaml` declared.

## Background

`lib/setup.ts` renders the repo's declared test list into an
`<available-tests>` block in the narrator's prompt. That list is
static — whatever the repo's manifest says, for every PR. On a
large repo it is long and mostly irrelevant to any given change.

CodeGraph traces import dependencies transitively to answer
"which test files does this change touch":
`git diff --name-only | codegraph affected --stdin`. That is a
mechanical, zero-LLM-cost query against a graph the runner
already has from BOOP-358.

This is the cheapest high-value item in the wave: the query
already exists, and the consumer block already exists. It is
separate from BOOP-359 because it feeds a different consumer (the
narrator's test guidance) with a different provenance (the head
side of the diff, so it must reflect what the PR changed, not
what the base looked like).

Note the head-side provenance: unlike the base-indexed briefing,
`affected` is computed *from the PR's changed files*. That is
correct and intended — the tests to run are determined by what
the PR touched. It does mean a hostile PR influences which tests
are suggested. The blast radius is bounded (the narrator can
still run anything in the declared list) and is worth noting
rather than defending against.

## Scope

1. In `lib/setup.ts`'s `<available-tests>` renderer, append a
   graph-derived section when an index is present: run
   `codegraph affected --stdin` over
   `git diff --name-only <reviewRange>`, map the result to
   runnable test commands using the same manifest the existing
   block uses.
2. Keep both sections, distinctly labeled — the manifest list is
   what the repo *supports*, the affected list is what this change
   *needs*. Do not replace one with the other.
3. Cap the affected list (e.g. top 10 files) and say when it is
   truncated.
4. Fall back silently when there is no index, when `affected`
   returns nothing, or when it errors. The block must be
   byte-identical to today in every one of those cases.
5. Reuse the BOOP-359 wrapper and the same feature flag.

## Non-goals

- Running the tests. The narrator does that with
  `run_command`; this ticket only tells it which to run.
- Reordering or pruning the manifest-declared list.
- Per-language test-command inference beyond what the manifest
  already expresses.

## Acceptance

- Test: with an index and a diff touching a module with a
  sibling test file, the block names that test file; without an
  index the prompt is byte-identical to today.
- Live check on a real PR: the narrator runs an affected test
  that the manifest block alone would not have suggested first.

## Status: shipped

Merged to main via PR #367 (`9760cd5`) — the wave is landed.

`affectedTestsMessage` in `setup.ts` (cap + rendering), the query
in the `code-graph` sub-stage, and the append in `narrateSubStage`.

### Both sections, in one block

The manifest list and the graph list are concatenated as sibling
tagged blocks, never substituted:

```
<available-tests>
- unit: `bun test`
</available-tests>
<affected-tests>
Tests the code graph says this PR touches. Prefer these over the
declared list above when choosing what to run: that list is what
the repo supports, this one is what the change actually reaches.
- apps/runner/src/lib/git.test.ts
</affected-tests>
```

Dropping the manifest list would hide tests the repo can run;
dropping the graph list would put every declared test back on
equal footing, which is the status quo this ticket exists to fix.

### The cap lives in the renderer, not the caller

An earlier version had the caller `slice(0, 10)` and the renderer
print `truncated at 10 of N`. That splits the truth: the notice
annotated a list it no longer matched, and at exactly 10 it
claimed truncation that had not happened. The renderer now owns
the cap so the notice and the list cannot disagree, and
`>=` became `>`. A wrong count here would make the model distrust
the whole section.

### Verified against the real binary

`affected` on a new `brandnew.ts` + its sibling test returned
`['apps/runner/src/index.test.ts', 'apps/runner/src/lib/brandnew.test.ts']`
— the sibling test is exactly the case the ticket's acceptance
criterion names, and it is not something the manifest list would
have surfaced first.

## Related

- BOOP-202 (setup manifest) — the `<available-tests>` block this
  extends.
- BOOP-358/338 — the index and the wrapper.
