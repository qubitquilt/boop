# Coverage claim: the plan pipeline against the recorded baseline

Every number below is read from an artifact and the artifact is named. A number that was not recorded reads "not recorded", never a zero and never an estimate.

## The run

The 25-pull-request ReviewBench test set ran through the plan pipeline as it now stands — no feature flag, no parallel pipeline — and its findings were judged by the same model that re-judged the old arm.

|                                  |                                            |
| -------------------------------- | ------------------------------------------ |
| Reviewer model                   | `qwen/qwen3-coder-30b-a3b-instruct`        |
| Judge model                      | `qwen/qwen3-coder-30b-a3b-instruct`        |
| Emission profile                 | `github`                                   |
| Concurrency                      | 5                                          |
| Corpus commit                    | `228f2a8d662c9c1c12d25757e23c52c9a6170d5a` |
| Pull requests finished           | 25                                         |
| Pull requests failed             | 0                                          |
| Ran the plan                     | 14                                         |
| Fell back to the chunk partition | 11                                         |

A pull request that fell back to the chunk partition and the skill dispatch ran the OLD shape, not the plan: the plan stage is fail-open by design. Those pull requests are counted as fallbacks here and in the plan-coverage table, never as plan runs.

## The arms

| Arm                                        | Judge                                        | PRs | Artifacts                                 |
| ------------------------------------------ | -------------------------------------------- | --: | ----------------------------------------- |
| recorded baseline (judge: claude-sonnet-5) | openrouter/anthropic/claude-sonnet-5         |  25 | `docs/bench-eval-20261102-150555`         |
| old arm, re-judged (same judge)            | openrouter/qwen/qwen3-coder-30b-a3b-instruct |  25 | `docs/bench-eval-20261225-200354/old-arm` |
| new arm, plan pipeline (same judge)        | openrouter/qwen/qwen3-coder-30b-a3b-instruct |  25 | `docs/bench-eval-20261225-200354`         |

The arms cover the same pull requests, so the corpus-wide totals are comparable.

14 of 25 pull request(s) in the new run ran the plan; 11 fell back to the chunk partition and the skill dispatch, which is the old shape, not the plan. The plan-coverage table names each one.

## Did the review run the plan?

The plan pipeline is fail-open: a plan that cannot be built, or one that leaves a changed range unassigned, falls back to the chunk partition and the skill dispatch. A fallback review is the old shape, not the plan, so it is counted as such.

| Pull request                               | Arm                                         | Packets | Changed ranges | Assigned | Reason                                                                                                         |
| ------------------------------------------ | ------------------------------------------- | ------: | -------------: | -------: | -------------------------------------------------------------------------------------------------------------- |
| AA-Factory/aafactory-prototype#17          | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| AY2526S2-CS2103T-W14-3/tp#152              | plan                                        |       3 |             81 |       81 | —                                                                                                              |
| DisciplinedSoftware/Codebase-Conversion#1  | plan                                        |       3 |             23 |       23 | —                                                                                                              |
| Marvell-Consulting/statswales-frontend#626 | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| NCATSTranslator/translator-ingests#336     | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| PaulStSmith/figlet-comment-generator#32    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 18 changed range(s) unassigned: 18 changed range(s) whose contract(s) resolved no concern bundle |
| PierreJanineh/TechDebtMCP#135              | plan                                        |       2 |             32 |       32 | —                                                                                                              |
| allan-mobley-jr/gimmes#468                 | plan                                        |       1 |             30 |       30 | —                                                                                                              |
| ardevd/jadx-collaboration#3                | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| brexhq/CrabTrap#15                         | plan                                        |       1 |             35 |       35 | —                                                                                                              |
| brianc/node-postgres#3650                  | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| cmik/apilix#12                             | plan                                        |       4 |             55 |       55 | —                                                                                                              |
| gagneurlab/PROTRIDER#10                    | plan                                        |       4 |            177 |      177 | —                                                                                                              |
| k1LoW/gh-copilot-review#9                  | plan                                        |       2 |              3 |        3 | —                                                                                                              |
| konturio/disaster-ninja-fe#1230            | plan                                        |       1 |              3 |        3 | —                                                                                                              |
| mheuss/chronicle#14                        | plan                                        |       2 |             99 |       99 | —                                                                                                              |
| renedierking/LANdalf#88                    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 2 changed range(s) unassigned: 2 changed range(s) whose contract(s) resolved no concern bundle   |
| scotthamilton77/agents-config#1            | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 51 changed range(s) unassigned: 51 changed range(s) whose contract(s) resolved no concern bundle |
| scottlz0310/Mcp-Docker#29                  | plan                                        |       3 |              7 |        7 | —                                                                                                              |
| sdsykes/fastimage#165                      | plan                                        |       3 |             38 |       38 | —                                                                                                              |
| simnaut/emdash#2                           | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| superhighfives/pika#200                    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card                                                                              |
| superyyrrzz/ForgeMap#106                   | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 1 changed range(s) unassigned: 1 changed range(s) whose contract(s) resolved no concern bundle   |
| vanyastaff/nebula#224                      | plan                                        |       4 |            337 |      337 | —                                                                                                              |
| wirechat/wirechat#183                      | plan                                        |       2 |             70 |       70 | —                                                                                                              |

14 of 25 pull request(s) ran the plan; 11 fell back.

## Is the judge a valid instrument?

**The judge reproduces the recorded baseline's coverage-miss class on every pull request, and does not reproduce the other metrics on every pull request.** The coverage-miss class — the metric the exit criterion names — agrees on 25/25 pull requests. The matching-miss class agrees on 18/25 and the grounded recall on 16/25; the pull requests that disagree are named below with their numbers. The A/B is therefore a comparison under an instrument that reproduces the reference measurement ON THE COVERAGE-MISS CLASS, and one that does not reproduce it on the matching-miss class or on the grounded recall: the coverage verdict below is the stronger of the two, and the recall comparison is the weaker. The recorded baseline's own numbers (judged by a different model) are a reference, not a control.

The old arm's own findings files, re-judged with this comparison's judge (`openrouter/qwen/qwen3-coder-30b-a3b-instruct`), are compared against the recorded baseline's committed classification, per pull request.

| Metric                             |      Agreement | Disagreeing pull requests |
| ---------------------------------- | -------------: | ------------------------: |
| Scope misses (class a)             | 25/25 (100.0%) |                         0 |
| Coverage misses (class b)          | 25/25 (100.0%) |                         0 |
| Matching misses (class c)          |  18/25 (72.0%) |                         7 |
| On-file, other issue (class d)     |  16/25 (64.0%) |                         9 |
| Golden TP entries covered          |  16/25 (64.0%) |                         9 |
| Grounded recall (per pull request) |  16/25 (64.0%) |                         9 |

**Matching misses (class c)** — the pull requests that disagree:

| Pull request                           | Recorded baseline | Old arm, re-judged |
| -------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03 |                 0 |                  2 |
| allan-mobley-jr_gimmes_468-e1477f8b    |                 0 |                  2 |
| ardevd_jadx-collaboration_3-853179dc   |                 6 |                  0 |
| brianc_node-postgres_3650-b922f0dd     |                 2 |                  0 |
| gagneurlab_PROTRIDER_10-b462b109       |                 9 |                 11 |
| sdsykes_fastimage_165-8fc7cd32         |                 4 |                  0 |
| superyyrrzz_ForgeMap_106-2f3977ed      |                13 |                 12 |

**On-file, other issue (class d)** — the pull requests that disagree:

| Pull request                                    | Recorded baseline | Old arm, re-judged |
| ----------------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          |                 1 |                  0 |
| NCATSTranslator_translator-ingests_336-efb31e9c |                13 |                 12 |
| allan-mobley-jr_gimmes_468-e1477f8b             |                 2 |                  0 |
| ardevd_jadx-collaboration_3-853179dc            |                 0 |                  2 |
| brianc_node-postgres_3650-b922f0dd              |                 4 |                  6 |
| konturio_disaster-ninja-fe_1230-d169e9da        |                10 |                  8 |
| mheuss_chronicle_14-04ac4c02                    |                 3 |                  2 |
| scottlz0310_Mcp-Docker_29-e7705d26              |                 9 |                 10 |
| sdsykes_fastimage_165-8fc7cd32                  |                 2 |                  5 |

**Golden TP entries covered** — the pull requests that disagree:

| Pull request                                    | Recorded baseline | Old arm, re-judged |
| ----------------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          |                 2 |                  1 |
| NCATSTranslator_translator-ingests_336-efb31e9c |                 4 |                  5 |
| ardevd_jadx-collaboration_3-853179dc            |                 2 |                  6 |
| gagneurlab_PROTRIDER_10-b462b109                |                 5 |                  3 |
| konturio_disaster-ninja-fe_1230-d169e9da        |                 3 |                  5 |
| mheuss_chronicle_14-04ac4c02                    |                 0 |                  1 |
| scottlz0310_Mcp-Docker_29-e7705d26              |                 4 |                  3 |
| sdsykes_fastimage_165-8fc7cd32                  |                 2 |                  3 |
| superyyrrzz_ForgeMap_106-2f3977ed               |                 1 |                  2 |

**Grounded recall (per pull request)** — the pull requests that disagree:

| Pull request                                    |   Recorded baseline |  Old arm, re-judged |
| ----------------------------------------------- | ------------------: | ------------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          | 0.14285714285714285 | 0.07142857142857142 |
| NCATSTranslator_translator-ingests_336-efb31e9c | 0.23529411764705882 | 0.29411764705882354 |
| ardevd_jadx-collaboration_3-853179dc            |  0.2222222222222222 |  0.6666666666666666 |
| gagneurlab_PROTRIDER_10-b462b109                | 0.23809523809523808 | 0.14285714285714285 |
| konturio_disaster-ninja-fe_1230-d169e9da        | 0.23076923076923078 | 0.38461538461538464 |
| mheuss_chronicle_14-04ac4c02                    |                   0 |                 0.1 |
| scottlz0310_Mcp-Docker_29-e7705d26              | 0.18181818181818182 | 0.13636363636363635 |
| sdsykes_fastimage_165-8fc7cd32                  | 0.14285714285714285 | 0.21428571428571427 |
| superyyrrzz_ForgeMap_106-2f3977ed               | 0.06666666666666667 | 0.13333333333333333 |

The judge's classifier answered the unmatched candidates `fp` (2), `tp` (21) — the prompt's own vocabulary, with no label outside it, so the novel_tp / novel_fp split is sound under this judge and is reported with the other metrics.

## The metrics

| Metric                                    | recorded baseline (judge: claude-sonnet-5) | old arm, re-judged (same judge) | new arm, plan pipeline (same judge) | delta (new arm − old arm, one judge) |
| ----------------------------------------- | -----------------------------------------: | ------------------------------: | ----------------------------------: | -----------------------------------: |
| PRs                                       |                                         25 |                              25 |                                  25 |                                   +0 |
| Golden TP entries                         |                                        352 |                             352 |                                 352 |                                   +0 |
| Candidates emitted                        |                                         75 |                              75 |                                  92 |                                  +17 |
| Grounded recall (micro, the compared PRs) |                                      0.145 |                           0.162 |                               0.051 |                               -0.111 |
| Coverage misses (class b)                 |                                        144 |                             144 |                                 246 |                                 +102 |
| Matching misses (class c)                 |                                         58 |                              51 |                                  64 |                                  +13 |
| Scope misses (class a)                    |                                          5 |                               5 |                                   5 |                                   +0 |
| On-file, other issue (class d)            |                                         94 |                              95 |                                  19 |                                  -76 |

## The coverage verdict

**The coverage-miss class (b) GREW:** 144 under the reference arm, 246 under the new arm (+102). The matching-miss class (c) went 51 to 64 (+13); the two together — every changed-file golden entry the review did not cover — went 195 to 310 (+115).

The reference arm is the **old arm, re-judged (same judge)**; the new arm is the **new arm, plan pipeline (same judge)**.

Across the compared pull requests, 50 golden entr(ies) the reference arm covered and the new arm did not, and 11 the new arm covered and the reference arm did not.

### What the plan dropped, and what it gained

A golden entry is named by its pull request, its file and its line. A dropped entry is one the reference arm's candidate covered and the new arm's did not.

**AA-Factory_aafactory-prototype_17-a1978cb7**

| Dropped   | File                                              | Line | Category    |
| --------- | ------------------------------------------------- | ---: | ----------- |
| golden #0 | `aafactory/src/tests/test_chat/test_mock_chat.py` |    1 | reliability |
| golden #2 | `aafactory/src/tests/test_chat/test_mock_chat.py` |   32 | testing     |

| Gained    | File                                              | Line | Category        |
| --------- | ------------------------------------------------- | ---: | --------------- |
| golden #3 | `aafactory/src/tests/test_chat/test_mock_chat.py` |   35 | testing         |
| golden #6 | `aafactory/src/tests/test_chat/test_mock_chat.py` |    1 | testing         |
| golden #8 | `aafactory/src/tests/test_chat/test_mock_chat.py` |   24 | maintainability |

**AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03**

| Dropped   | File                                           | Line | Category         |
| --------- | ---------------------------------------------- | ---: | ---------------- |
| golden #1 | `src/main/java/seedu/address/model/Model.java` |  167 | api-architecture |

| Gained    | File                                                          | Line | Category         |
| --------- | ------------------------------------------------------------- | ---: | ---------------- |
| golden #7 | `src/main/java/seedu/address/model/location/NoteContent.java` |   18 | api-architecture |

**DisciplinedSoftware_Codebase-Conversion_1-4b46d68c**

| Dropped    | File                                   | Line | Category    |
| ---------- | -------------------------------------- | ---: | ----------- |
| golden #4  | `fortran_to_rust/test_harness.py`      |  672 | correctness |
| golden #37 | `fortran_to_rust/benchmarker.py`       |  183 | correctness |
| golden #42 | `fortran_to_rust/strategies/hybrid.py` |   97 | correctness |
| golden #43 | `fortran_to_rust/test_harness.py`      |  553 | correctness |
| golden #45 | `fortran_to_rust/benchmarker.py`       |  183 | correctness |

**Marvell-Consulting_statswales-frontend_626-30ba27a5**

| Gained    | File                                      | Line | Category |
| --------- | ----------------------------------------- | ---: | -------- |
| golden #3 | `src/publisher/services/publisher-api.ts` |  924 | security |

**NCATSTranslator_translator-ingests_336-efb31e9c**

| Dropped   | File                                             | Line | Category    |
| --------- | ------------------------------------------------ | ---: | ----------- |
| golden #1 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  167 | correctness |
| golden #2 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  257 | correctness |
| golden #4 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |   97 | correctness |
| golden #5 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  138 | correctness |

**PaulStSmith_figlet-comment-generator_32-1d0b6642**

| Dropped   | File                                      | Line | Category    |
| --------- | ----------------------------------------- | ---: | ----------- |
| golden #9 | `.github/workflows/publish-figlet-ts.yml` |    8 | reliability |

**allan-mobley-jr_gimmes_468-e1477f8b**

| Gained    | File                               | Line | Category    |
| --------- | ---------------------------------- | ---: | ----------- |
| golden #2 | `src/gimmes/strategy/staleness.py` |   80 | correctness |

**ardevd_jadx-collaboration_3-853179dc**

| Dropped    | File                                                     | Line | Category    |
| ---------- | -------------------------------------------------------- | ---: | ----------- |
| golden #2  | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |  550 | reliability |
| golden #4  | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |   61 | reliability |
| golden #5  | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |  589 | correctness |
| golden #12 | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |   44 | reliability |

| Gained    | File                                                     | Line | Category    |
| --------- | -------------------------------------------------------- | ---: | ----------- |
| golden #1 | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |  645 | correctness |

**brexhq_CrabTrap_15-5ef0884c**

| Dropped   | File                    | Line | Category    |
| --------- | ----------------------- | ---: | ----------- |
| golden #2 | `internal/admin/api.go` |  331 | correctness |

**cmik_apilix_12-0c34439a**

| Dropped    | File                                              | Line | Category    |
| ---------- | ------------------------------------------------- | ---: | ----------- |
| golden #3  | `client/src/utils/syncEngine.ts`                  |   49 | correctness |
| golden #19 | `client/src/utils/sync/s3Adapter.ts`              |   20 | correctness |
| golden #25 | `client/src/utils/sync/s3Adapter.ts`              |   27 | correctness |
| golden #27 | `client/src/utils/storageDriver.ts`               |  185 | security    |
| golden #33 | `client/src/components/WorkspaceManagerModal.tsx` |  287 | correctness |

**gagneurlab_PROTRIDER_10-b462b109**

| Dropped    | File                                  | Line | Category         |
| ---------- | ------------------------------------- | ---: | ---------------- |
| golden #0  | `src/protrider/model/model_helper.py` |   75 | correctness      |
| golden #16 | `src/protrider/pipeline.py`           |  509 | correctness      |
| golden #20 | `src/protrider/stats.py`              |   34 | api-architecture |

**k1LoW_gh-copilot-review_9-f9828193**

| Dropped   | File                        | Line | Category    |
| --------- | --------------------------- | ---: | ----------- |
| golden #0 | `internal/github/github.go` |   84 | correctness |
| golden #1 | `internal/github/github.go` |  100 | correctness |
| golden #2 | `internal/github/github.go` |   91 | correctness |

**konturio_disaster-ninja-fe_1230-d169e9da**

| Dropped    | File                                                        | Line | Category    |
| ---------- | ----------------------------------------------------------- | ---: | ----------- |
| golden #1  | `src/core/logical_layers/renderers/GenericRenderer.ts`      |  237 | reliability |
| golden #5  | `src/core/logical_layers/renderers/GenericRenderer.test.ts` |   47 | testing     |
| golden #7  | `src/core/logical_layers/renderers/GenericRenderer.ts`      |  228 | reliability |
| golden #14 | `src/core/logical_layers/renderers/GenericRenderer.ts`      |  238 | correctness |
| golden #16 | `src/core/logical_layers/renderers/GenericRenderer.test.ts` |   48 | testing     |

**mheuss_chronicle_14-04ac4c02**

| Dropped   | File                                               | Line | Category    |
| --------- | -------------------------------------------------- | ---: | ----------- |
| golden #6 | `chronicle-daemon/crates/storage/src/retention.rs` |  150 | reliability |

**renedierking_LANdalf_88-bc1698f4**

| Dropped   | File                                          | Line | Category    |
| --------- | --------------------------------------------- | ---: | ----------- |
| golden #0 | `src/API/Services/DeviceMonitoringService.cs` |  184 | reliability |
| golden #1 | `src/API/Dockerfile`                          |   31 | correctness |

| Gained    | File                                          | Line | Category    |
| --------- | --------------------------------------------- | ---: | ----------- |
| golden #3 | `src/API/Services/DeviceMonitoringService.cs` |  176 | reliability |

**scottlz0310_Mcp-Docker_29-e7705d26**

| Dropped    | File                                                   | Line | Category    |
| ---------- | ------------------------------------------------------ | ---: | ----------- |
| golden #1  | `services/copilot-review-mcp/internal/auth/handler.go` |  173 | security    |
| golden #24 | `services/copilot-review-mcp/internal/auth/handler.go` |   90 | security    |
| golden #31 | `docker-compose.yml`                                   |   58 | reliability |

**sdsykes_fastimage_165-8fc7cd32**

| Dropped    | File                                      | Line | Category         |
| ---------- | ----------------------------------------- | ---: | ---------------- |
| golden #6  | `lib/fastimage/fastimage_parsing/jpeg.rb` |   45 | api-architecture |
| golden #11 | `lib/fastimage/fastimage_parsing/jpeg.rb` |   40 | correctness      |
| golden #24 | `lib/fastimage/fastimage_parsing/exif.rb` |   19 | reliability      |

**superhighfives_pika_200-b227aff0**

| Dropped    | File                                   | Line | Category    |
| ---------- | -------------------------------------- | ---: | ----------- |
| golden #1  | `Pika/Services/Eyedroppers.swift`      |  284 | correctness |
| golden #19 | `Pika/Views/NavigationMenuItems.swift` |  101 | correctness |

| Gained     | File                                  | Line | Category    |
| ---------- | ------------------------------------- | ---: | ----------- |
| golden #3  | `Pika/Services/Eyedroppers.swift`     |  236 | correctness |
| golden #15 | `Pika/Views/ColorHistoryDrawer.swift` |  218 | correctness |

**superyyrrzz_ForgeMap_106-2f3977ed**

| Dropped    | File                                       | Line | Category      |
| ---------- | ------------------------------------------ | ---: | ------------- |
| golden #1  | `docfx/templates/forgemap/public/main.css` |  241 | accessibility |
| golden #13 | `docfx/templates/forgemap/public/main.css` |  124 | accessibility |

| Gained    | File                         | Line | Category    |
| --------- | ---------------------------- | ---: | ----------- |
| golden #0 | `.github/workflows/docs.yml` |   26 | reliability |

**vanyastaff_nebula_224-d5ba86dd**

| Dropped    | File                                        | Line | Category    |
| ---------- | ------------------------------------------- | ---: | ----------- |
| golden #0  | `crates/credential/src/layer/encryption.rs` |  133 | correctness |
| golden #10 | `crates/credential/src/credentials/mod.rs`  |   26 | correctness |

**wirechat_wirechat_183-6e3156e7**

| Dropped    | File                         | Line | Category    |
| ---------- | ---------------------------- | ---: | ----------- |
| golden #14 | `src/Livewire/Chat/Chat.php` |  654 | correctness |

## Where the regression comes from

The new arm's findings come from a different reviewer model than the old arm's, so a coverage-miss class that grew could be the model rather than the shape. The fallback pull requests settle it: they ran the OLD shape — the chunk partition and the skill dispatch — on the NEW arm's model. The numbers below are the coverage-miss class over each group's own pull requests, in each arm, under the one judge. The two groups are different pull requests, so this is a decomposition, not a controlled experiment.

| Group                                    | Pull requests | Golden TP | Old arm | New arm | Delta | Old rate | New rate |
| ---------------------------------------- | ------------: | --------: | ------: | ------: | ----: | -------: | -------: |
| Ran the plan (the new shape)             |            14 |       220 |      89 |     182 |   +93 |    0.405 |    0.827 |
| Fell back (the old shape, the new model) |            11 |       132 |      55 |      64 |    +9 |    0.417 |    0.485 |

The rate is the coverage-miss class over the golden TP entries: the share of the corpus's changed-file golden findings the review did not cover.

**The coverage-miss class grew on BOTH groups, and the plan group grew much the faster.** The fallback pull requests — the old shape on the new arm's model — grew by +9 entries and their rate moved from 0.417 to 0.485. The plan pull requests grew by +93 entries and their rate moved from 0.405 to 0.827. So the reviewer's model accounts for part of the growth and the plan for the rest, and the plan's share is the larger one — but the two groups are different pull requests, so this is a decomposition, not a controlled experiment, and the split between the model and the shape is not exact.

## The cost metrics

| Metric                    | recorded baseline (judge: claude-sonnet-5) | old arm, re-judged (same judge) | new arm, plan pipeline (same judge) | delta (new arm − old arm, one judge) |
| ------------------------- | -----------------------------------------: | ------------------------------: | ----------------------------------: | -----------------------------------: |
| Model calls per review    |                               not recorded |                    not recorded |                                83.8 |                                  n/a |
| Tokens per review (total) |                               not recorded |                    not recorded |                         1,423,367.4 |                                  n/a |
| Wall clock per review (s) |                                      233.8 |                           233.8 |                               299.7 |                                +66.0 |

- **Model calls per review** — recorded baseline (judge: claude-sonnet-5): not recorded — the run wrote no cost accounting; old arm, re-judged (same judge): not recorded — the run wrote no cost accounting; new arm, plan pipeline (same judge): the run's cost accounting (model_calls)
- **Tokens per review (total)** — recorded baseline (judge: claude-sonnet-5): not recorded — the findings files carry no total_tokens (usage keys: ['time_in_ms']); old arm, re-judged (same judge): not recorded — the findings files carry no total_tokens (usage keys: ['time_in_ms']); new arm, plan pipeline (same judge): the findings files' usage.total_tokens
- **Wall clock per review (s)** — recorded baseline (judge: claude-sonnet-5): the findings files' usage.time_in_ms (in seconds); old arm, re-judged (same judge): the findings files' usage.time_in_ms (in seconds); new arm, plan pipeline (same judge): the findings files' usage.time_in_ms (in seconds)

The two cost rows above are the runner's own cost accounting (the artifact the adapter writes). The run log's completion records hold every model call the run made, and they are higher: the accounting sums the lens rows, the decision rows and five named orchestrator stage rows, and two stages that make model calls of their own — the adversary-traps pass and the STE polisher — carry no row in that sum. The run log's numbers are the complete ones, and the accounting's are the runner's own.

| Metric                                                    |                                                       New arm, from the run log |
| --------------------------------------------------------- | ------------------------------------------------------------------------------: |
| Model calls per review (the run log's completion records) |                                                                           103.0 |
| &nbsp;&nbsp;source                                        | the run log's completion records (one line per model call, with its step count) |
| Tokens per review (the run log's completion records)      |                                                                     1,795,132.4 |
| &nbsp;&nbsp;source                                        |              the run log's completion records (the provider's own token counts) |

### The two shapes, on one model

The plan pull requests and the fallback pull requests ran in the SAME run, on the SAME model. The fallback group ran the old shape — the chunk partition and the skill dispatch — so the two rows are the new shape's cost against the old shape's cost with the reviewer model held constant. It is the only cost comparison here that holds the model still.

| Group                        | Pull requests | Model invocations per review | Model steps per review | Tokens per review |
| ---------------------------- | ------------: | ---------------------------: | ---------------------: | ----------------: |
| Ran the plan (the new shape) |            14 |                          7.6 |                   50.4 |           887,810 |
| Fell back (the old shape)    |            11 |                         16.2 |                  169.8 |         2,949,906 |

A **model invocation** is one agent-loop call — the unit the epic's "about nineteen model calls" is in, and the unit the pipeline's stages count. A **model step** is one request inside such a call; the tokens ride the steps, and a model that loops longer spends more. The old shape's invocation count here is the measured counterpart of the epic's code-derived "about nineteen", and the new shape's is the measured counterpart of its "six plus the packet count".

- **The wall-clock column is model-confounded.** The recorded baseline ran on `openrouter/auto` and this run ran on `qwen/qwen3-coder-30b-a3b-instruct`; the wall clock compares two different models, so it bounds the cost, it does not equal it.
- **The old arm's tokens and model calls are not recoverable.** The recorded baseline carried wall time only — `RETRO.md` §4.1-4.2 says "Only wall time is recorded; tokens and cost are null" and the 25 findings files carry `usage.time_in_ms` alone — and the panel that produced it is gone from the code, so it cannot be re-run. A run that recorded nothing is not a run that spent nothing.
- **The "about nineteen model calls" figure is code-derived, not recorded.** It comes from the epic body (#1368) and `docs/plans/2026-12-03-contract-centered-review.md`, which point at `apps/runner/src/lib/experts.ts` and `apps/runner/src/lib/tools.ts`: a panel of up to ten skill-experts, each bound to the whole diff range. No run recorded it.

## Where each number came from

- **recorded baseline (judge: claude-sonnet-5)** — `docs/bench-eval-20261102-150555`
  - class counts: `docs/bench-eval-20261102-150555/analysis/coverage-map.json` (the baseline's classify.py output)
  - grounded recall: `docs/bench-eval-20261102-150555/analysis/coverage-map.json` — the covered golden TP entries over the golden TP entries, over the compared pull requests
  - recorded micro recall (the whole run): `docs/bench-eval-20261102-150555/scoring/results.json` → micro.overall.grounded_recall = 0.14488636363636365
  - tables: `docs/bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md` — the recorded baseline's own tables, inside its committed note
- **old arm, re-judged (same judge)** — `docs/bench-eval-20261225-200354/old-arm`
  - class counts: `docs/bench-eval-20261225-200354/old-arm/analysis/coverage-map.json` (the baseline's classify.py output)
  - grounded recall: `docs/bench-eval-20261225-200354/old-arm/analysis/coverage-map.json` — the covered golden TP entries over the golden TP entries, over the compared pull requests
  - recorded micro recall (the whole run): `docs/bench-eval-20261225-200354/old-arm/scoring/results.json` → micro.overall.grounded_recall = 0.16193181818181818
  - tables: `docs/bench-eval-20261225-200354/old-arm/analysis/tables.md` (the baseline's make_tables.py output)
- **new arm, plan pipeline (same judge)** — `docs/bench-eval-20261225-200354`
  - class counts: `docs/bench-eval-20261225-200354/analysis/coverage-map.json` (the baseline's classify.py output)
  - grounded recall: `docs/bench-eval-20261225-200354/analysis/coverage-map.json` — the covered golden TP entries over the golden TP entries, over the compared pull requests
  - recorded micro recall (the whole run): `docs/bench-eval-20261225-200354/scoring/results.json` → micro.overall.grounded_recall = 0.05113636363636364
  - tables: `docs/bench-eval-20261225-200354/analysis/tables.md` (the baseline's make_tables.py output)
