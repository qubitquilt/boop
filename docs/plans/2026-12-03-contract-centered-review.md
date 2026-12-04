# Contract-centered review: a plan, then packets

Plan for the epic [#1368](https://github.com/qubitquilt/boop/issues/1368)
and its twelve child tickets. The epic body holds the waves and the
settled decisions; this document holds the how: the current state each
ticket starts from, the mechanism each one introduces, the build order,
and the verification each one owes.

The epic's exit criterion still gates the merge. This plan never
replaces it.

## The current state

A pull request is reviewed by a panel of up to ten skill-experts.
`apps/runner/src/lib/experts.ts` builds every expert prompt with the
same full diff range, and `apps/runner/src/lib/tools.ts` binds
`git_diff` to that one range, so each of the ten experts can read the
whole change set. A full run costs about nineteen model calls.

The catalog behind that panel is thirty narrow skills, one markdown file
each under `apps/k8s/base/runner-config/skills/boop/review/`, each
tagged `correctness` or `pattern`. Nothing groups them by concern, so
`apps/runner/src/lib/classify.ts` ranks the flat menu and the ceiling in
`apps/runner/src/lib/experts/registry.ts` takes the top entries. A
category that loses the ranking never runs.

The evidence that this is the wrong shape is on disk.
`docs/bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md` classifies the
56 golden findings the 25-PR run missed: 35 (62%) are coverage misses,
a changed file no candidate ever landed on, and 18 (32%) are matching
misses. The analysis names the cause: the dispatch pools never carried a
documentation or config lens, so a whole category produced no candidate
at all.

## The mechanism

The panel becomes a plan, the plan becomes packets, and the packets
return typed answers an orchestrator adjudicates.

```
survey  -> one tool-enabled call -> contract cards
assign  -> one Decisions call    -> one concern bundle per contract
partition -> mechanical         -> one packet per changed range
read    -> packets               -> one scoped answer per packet
adjudicate -> one call           -> deduped findings, drops, follow-ups
```

Coverage stops being an accident of the panel and becomes a property of
the plan. Every changed range belongs to exactly one packet, and the
check is set equality over the ranges, not a judgment.

## The decisions, settled

These were settled by the maintainer on 2026-12-03. A ticket that
contradicts one of them is a bug in the ticket, not a license to
re-decide.

| Decision                                                                              | Consequence for the build                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A packet is scoped to a **contract or behavior**, not a file region and not a concern | A concern-scoped packet reads widely and the run is back to ten full passes. The survey must name contracts, not files.                                                                                                   |
| Concern bundles live in the **catalog**                                               | A human defines them once. Each bundle declares the question kind its skills answer, the contract kinds it applies to, and whether it is always-on. The plan picks bundles; it cannot drop a category.                    |
| **No feature flag**                                                                   | Today's dispatch survives as the fail-open path. A plan that fails, returns an unusable plan, or leaves ranges uncovered falls back to the chunk partition and the skill dispatch, and the summary says the fallback ran. |
| The tier ceilings count **packets**                                                   | solo 3, power_solo 5, team 8, enterprise 12. `docs/pricing.md` changes with it.                                                                                                                                           |
| A tenant's custom lens keeps a **whole-change packet** outside the plan's partition   | The lens owns no ranges. Tenant intent is unchanged.                                                                                                                                                                      |

## The build order

The waves are ordered by dependency. The board carries the edges, so
"what can start now" is answerable without reading a body.

| Order | Ticket                                                                                                                    | Wave      | Blocked by       | Blocked by it          |
| ----- | ------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------- | ---------------------- |
| 1     | [#1369](https://github.com/qubitquilt/boop/issues/1369) the skill catalog carries concern bundles                         | catalog   | —                | 1370, 1371, 1372, 1378 |
| 2     | [#1370](https://github.com/qubitquilt/boop/issues/1370) the tier ceilings count packets, not skills                       | catalog   | 1369             | 1378                   |
| 2     | [#1371](https://github.com/qubitquilt/boop/issues/1371) the survey names the contracts the change touches                 | plan      | 1369             | 1372                   |
| 3     | [#1372](https://github.com/qubitquilt/boop/issues/1372) the plan assigns a concern bundle to every contract               | plan      | 1369, 1371       | 1373                   |
| 4     | [#1373](https://github.com/qubitquilt/boop/issues/1373) the plan partitions the changed ranges into packets               | plan      | 1372             | 1374                   |
| 5     | [#1374](https://github.com/qubitquilt/boop/issues/1374) a packet reads its own scope and answers its own question         | packets   | 1373             | 1375, 1376, 1377       |
| 6     | [#1375](https://github.com/qubitquilt/boop/issues/1375) the orchestrator adjudicates the packets' answers                 | packets   | 1374             | 1377, 1379             |
| 6     | [#1376](https://github.com/qubitquilt/boop/issues/1376) the decision API judges a finding against the question it answers | packets   | 1374             | 1377                   |
| 7     | [#1377](https://github.com/qubitquilt/boop/issues/1377) the review workflow runs the plan and the packets                 | cutover   | 1374, 1375, 1376 | 1380                   |
| 7     | [#1378](https://github.com/qubitquilt/boop/issues/1378) the Job carries the bundle set and the packet ceiling             | cutover   | 1369, 1370, 1377 | 1380                   |
| 8     | [#1379](https://github.com/qubitquilt/boop/issues/1379) the review publishes the coverage it claims                       | cutover   | 1375             | 1380                   |
| 9     | [#1380](https://github.com/qubitquilt/boop/issues/1380) the coverage claim is measured against the recorded baseline      | benchmark | 1377, 1378, 1379 | —                      |

## What each wave is for

**The catalog wave** gives the run something to assign. A bundle names
the question kind its skills answer, the contract kinds it applies to,
and whether it is always-on, and the generator that already writes the
skill index writes the bundle index and the receiver's seed beside it.
The tier ceilings change in the same wave because a packet's coverage
is counted in the bundles it carries.

**The plan wave** is the new middle. The survey names the contracts the
change touches, the assignment picks a bundle per contract, and the plan
builder gives every changed range to exactly one packet. Coverage becomes
set equality over the ranges, which is a mechanical gate rather than a
property of the panel.

**The packets wave** turns a plan into work. A packet reads its own
ranges and answers its own question. The dispatch reuses `runExperts`
unchanged, and the orchestrator reconciles the answers, and the decision
API learns the question a finding was asked.

**The cutover wave** puts the plan on the review's path and measures it.
The workflow definition swaps classify and dispatch for the plan stages,
the receiver carries the bundle set and the packet ceiling, the review
publishes its coverage, and the 25-PR corpus is re-run against the
recorded baseline.

## The two things that must not be skipped

**The fail-open path.** A plan that cannot be produced, an assignment
that cannot be made, a tenant whose tier buys no eligible concern
bundle, or a plan with an unassigned range falls back to the chunk
partition and today's skill dispatch, and the summary says the fallback
ran. That is error handling the repo's invariants already require, and
it is the reason there is no feature flag here.

**The measurement.** The decision to replace the dispatch in place was
made for the build speed. The coverage claim is a claim about a corpus,
so [#1380](https://github.com/qubitquilt/boop/issues/1380) measures it:
the coverage-miss class, the matching-miss class, the recall, the model
calls and the tokens per review, each against the baseline in
`docs/bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md`. A regression
there is the signal to reconsider the design, not a number to explain
away.

## The surfaces

| Surface                                                                   | Role                                    |
| ------------------------------------------------------------------------- | --------------------------------------- |
| `apps/runner/src/lib/experts/registry.ts`                                 | the catalog and the dispatch ceiling    |
| `apps/runner/src/lib/experts.ts`                                          | the expert prompt and the dispatch pool |
| `apps/runner/src/lib/experts/skill_index.gen.ts`                          | generated                               |
| `apps/runner/src/lib/classify.ts`                                         | the decision question shape             |
| `apps/runner/src/lib/decisions/`                                          | the decision client and the policy      |
| `apps/runner/src/lib/git.ts`                                              | the changed line ranges                 |
| `apps/runner/src/lib/reading_coverage.ts`                                 | the second coverage signal              |
| `apps/runner/src/lib/chunking.ts`                                         | the fallback partition                  |
| `apps/runner/src/lib/validate.ts`                                         | the per-finding verdict                 |
| `apps/runner/src/lib/adversary.ts`                                        | the per-finding challenge               |
| `apps/runner/src/lib/workflow.ts`                                         | the stage table                         |
| `apps/runner/src/lib/workflow_dispatch_stages.ts`                         | the dispatch stage                      |
| `apps/runner/src/lib/workflow_narrate_stages.ts`                          | the narrate stage                       |
| `apps/runner/src/lib/walkthrough.ts`                                      | the survey stage                        |
| `apps/runner/src/lib/walkthrough_verify.ts`                               | the reference guard                     |
| `apps/runner/scripts/gen-skill-index.ts`                                  | the generator                           |
| `apps/k8s/base/runner-config/skills/boop/review/`                         | the skill bodies                        |
| `workflows/pr-review.yaml`                                                | the definition                          |
| `apps/runner/src/lib/parity_definition.gen.ts`                            | generated                               |
| `apps/receiver/skills/skill_seed.json`                                    | generated                               |
| `apps/receiver/internal/store/skills.go`                                  | the skill catalog                       |
| `apps/receiver/internal/store/migrations.go`                              | the bundle tables                       |
| `apps/receiver/internal/webhook/jobbuilder.go`                            | the Job env                             |
| `apps/receiver/internal/store/pr_type_experts.go`                         | the per-type pools                      |
| `apps/receiver/internal/tenantconfig/fields.go`                           | the tenant lens                         |
| `docs/skills.md`, `docs/pricing.md`, `docs/runner.md`, `docs/receiver.md` | the contract documents                  |

## The verification each ticket owes

| Ticket | Validation                                                                                  |
| ------ | ------------------------------------------------------------------------------------------- |
| 1369   | `make -C apps/runner test`, `make -C apps/receiver test`                                    |
| 1370   | `make -C apps/receiver test`, including a test against the migrated schema                  |
| 1371   | `make -C apps/runner test`                                                                  |
| 1372   | `make -C apps/runner test`                                                                  |
| 1373   | `make -C apps/runner test`                                                                  |
| 1374   | `make -C apps/runner test`                                                                  |
| 1375   | `make -C apps/runner test`                                                                  |
| 1376   | `make -C apps/runner test`                                                                  |
| 1377   | `make -C apps/runner test`, including the parity definition test                            |
| 1378   | `make -C apps/runner test`, `make -C apps/receiver test`, `make -C apps/receiver api-drift` |
| 1379   | `make -C apps/runner test`                                                                  |
| 1380   | `make -C apps/runner test`, and the bench adapter's contract test                           |

A new pipeline step needs a test beside the module, not only in
`src/index.test.ts`. A docs-only change owes `pnpm format:docs:check`.

## What this plan does not settle

- The bundle taxonomy itself. #1369 defines the shape; the names are
  the catalog's business and the always-on flags are the human's call.
- The prompt wording of the survey, the packet, and the orchestrator.
  Those are model-facing text and they are measured, not predicted.
- Whether the coverage-miss class shrinks. #1380 measures it, and the
  answer reopens the design if it does not.

## See also

- [The epic](https://github.com/qubitquilt/boop/issues/1368) — the waves
  and the settled decisions.
- [GOLDEN-MISS-ANALYSIS.md](../bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md)
  — the recorded baseline.
- [docs/skills.md](../skills.md) — the catalog reference.
- [docs/pricing.md](../pricing.md) — the tier ladder.
- [docs/runner.md](../runner.md) — the pipeline.
- [docs/receiver.md](../receiver.md) — the Job contract.
