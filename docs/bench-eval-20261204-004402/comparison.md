# Coverage claim: the plan pipeline against the recorded baseline

Every number below is read from an artifact and the artifact is named. A number that was not recorded reads "not recorded", never a zero and never an estimate.

## The run

The 25-pull-request ReviewBench test set ran through the plan pipeline as it now stands — no feature flag, no parallel pipeline — and its findings were judged by the same model that re-judged the old arm.

|                                  |                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Reviewer model                   | `qwen/qwen3-coder-30b-a3b-instruct`                                                                                              |
| Judge model                      | `qwen/qwen3-coder-30b-a3b-instruct`                                                                                              |
| Emission profile                 | `github`                                                                                                                         |
| Concurrency                      | 5                                                                                                                                |
| Corpus commit                    | `228f2a8d662c9c1c12d25757e23c52c9a6170d5a`                                                                                       |
| Note                             | the corpus ran on a cheap paid model: the free model's account-wide daily cap is 1000 requests and this corpus costs about 4,300 |
| Pull requests finished           | 25                                                                                                                               |
| Pull requests failed             | 0                                                                                                                                |
| Ran the plan                     | 4                                                                                                                                |
| Fell back to the chunk partition | 21                                                                                                                               |

A pull request that fell back to the chunk partition and the skill dispatch ran the OLD shape, not the plan: the plan stage is fail-open by design. Those pull requests are counted as fallbacks here and in the plan-coverage table, never as plan runs.

## The arms

| Arm                                        | Judge                                        | PRs | Artifacts                                 |
| ------------------------------------------ | -------------------------------------------- | --: | ----------------------------------------- |
| recorded baseline (judge: claude-sonnet-5) | openrouter/anthropic/claude-sonnet-5         |  25 | `docs/bench-eval-20261102-150555`         |
| old arm, re-judged (same judge)            | openrouter/qwen/qwen3-coder-30b-a3b-instruct |  25 | `docs/bench-eval-20261204-004402/old-arm` |
| new arm, plan pipeline (same judge)        | openrouter/qwen/qwen3-coder-30b-a3b-instruct |  25 | `docs/bench-eval-20261204-004402`         |

The arms cover the same pull requests, so the corpus-wide totals are comparable.

4 of 25 pull request(s) in the new run ran the plan; 21 fell back to the chunk partition and the skill dispatch, which is the old shape, not the plan. The plan-coverage table names each one.

## Did the review run the plan?

The plan pipeline is fail-open: a plan that cannot be built, or one that leaves a changed range unassigned, falls back to the chunk partition and the skill dispatch. A fallback review is the old shape, not the plan, so it is counted as such.

| Pull request                               | Arm                                         | Packets | Changed ranges | Assigned | Reason                                         |
| ------------------------------------------ | ------------------------------------------- | ------: | -------------: | -------: | ---------------------------------------------- |
| AA-Factory/aafactory-prototype#17          | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| AY2526S2-CS2103T-W14-3/tp#152              | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 28 changed range(s) unassigned   |
| DisciplinedSoftware/Codebase-Conversion#1  | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| Marvell-Consulting/statswales-frontend#626 | plan                                        |       1 |              5 |        5 | —                                              |
| NCATSTranslator/translator-ingests#336     | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| PaulStSmith/figlet-comment-generator#32    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 5 changed range(s) unassigned    |
| PierreJanineh/TechDebtMCP#135              | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 17 changed range(s) unassigned   |
| allan-mobley-jr/gimmes#468                 | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 18 changed range(s) unassigned   |
| ardevd/jadx-collaboration#3                | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 4 changed range(s) unassigned    |
| brexhq/CrabTrap#15                         | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 4 changed range(s) unassigned    |
| brianc/node-postgres#3650                  | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 2 changed range(s) unassigned    |
| cmik/apilix#12                             | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 27 changed range(s) unassigned   |
| gagneurlab/PROTRIDER#10                    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| k1LoW/gh-copilot-review#9                  | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 1 changed range(s) unassigned    |
| konturio/disaster-ninja-fe#1230            | plan                                        |       1 |              3 |        3 | —                                              |
| mheuss/chronicle#14                        | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| renedierking/LANdalf#88                    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| scotthamilton77/agents-config#1            | plan                                        |       3 |             63 |       63 | —                                              |
| scottlz0310/Mcp-Docker#29                  | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 3 changed range(s) unassigned    |
| sdsykes/fastimage#165                      | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 6 changed range(s) unassigned    |
| simnaut/emdash#2                           | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 1270 changed range(s) unassigned |
| superhighfives/pika#200                    | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |
| superyyrrzz/ForgeMap#106                   | plan                                        |       2 |              3 |        3 | —                                              |
| vanyastaff/nebula#224                      | fallback (chunk partition + skill dispatch) |       — |              — |        — | the plan left 294 changed range(s) unassigned  |
| wirechat/wirechat#183                      | fallback (chunk partition + skill dispatch) |       — |              — |        — | the survey named no contract card              |

4 of 25 pull request(s) ran the plan; 21 fell back.

## Is the judge a valid instrument?

**The judge reproduces the recorded baseline's coverage-miss class on every pull request, and does not reproduce the other metrics on every pull request.** The coverage-miss class — the metric the exit criterion names — agrees on 25/25 pull requests. The matching-miss class agrees on 19/25 and the grounded recall on 17/25; the pull requests that disagree are named below with their numbers. The A/B is therefore a comparison under an instrument that reproduces the reference measurement ON THE COVERAGE-MISS CLASS, and one that does not reproduce it on the matching-miss class or on the grounded recall: the coverage verdict below is the stronger of the two, and the recall comparison is the weaker. The recorded baseline's own numbers (judged by a different model) are a reference, not a control.

The old arm's own findings files, re-judged with this comparison's judge (`openrouter/qwen/qwen3-coder-30b-a3b-instruct`), are compared against the recorded baseline's committed classification, per pull request.

| Metric                             |      Agreement | Disagreeing pull requests |
| ---------------------------------- | -------------: | ------------------------: |
| Scope misses (class a)             | 25/25 (100.0%) |                         0 |
| Coverage misses (class b)          | 25/25 (100.0%) |                         0 |
| Matching misses (class c)          |  19/25 (76.0%) |                         6 |
| On-file, other issue (class d)     |  17/25 (68.0%) |                         8 |
| Golden TP entries covered          |  17/25 (68.0%) |                         8 |
| Grounded recall (per pull request) |  17/25 (68.0%) |                         8 |

**Matching misses (class c)** — the pull requests that disagree:

| Pull request                           | Recorded baseline | Old arm, re-judged |
| -------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03 |                 0 |                  2 |
| ardevd_jadx-collaboration_3-853179dc   |                 6 |                  0 |
| brexhq_CrabTrap_15-5ef0884c            |                 1 |                  8 |
| brianc_node-postgres_3650-b922f0dd     |                 2 |                  0 |
| gagneurlab_PROTRIDER_10-b462b109       |                 9 |                 11 |
| mheuss_chronicle_14-04ac4c02           |                 3 |                  0 |

**On-file, other issue (class d)** — the pull requests that disagree:

| Pull request                                    | Recorded baseline | Old arm, re-judged |
| ----------------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          |                 1 |                  0 |
| NCATSTranslator_translator-ingests_336-efb31e9c |                13 |                 11 |
| ardevd_jadx-collaboration_3-853179dc            |                 0 |                  4 |
| brexhq_CrabTrap_15-5ef0884c                     |                 6 |                  0 |
| brianc_node-postgres_3650-b922f0dd              |                 4 |                  6 |
| cmik_apilix_12-0c34439a                         |                12 |                 13 |
| konturio_disaster-ninja-fe_1230-d169e9da        |                10 |                  9 |
| mheuss_chronicle_14-04ac4c02                    |                 3 |                  5 |

**Golden TP entries covered** — the pull requests that disagree:

| Pull request                                    | Recorded baseline | Old arm, re-judged |
| ----------------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          |                 2 |                  1 |
| NCATSTranslator_translator-ingests_336-efb31e9c |                 4 |                  6 |
| ardevd_jadx-collaboration_3-853179dc            |                 2 |                  4 |
| brexhq_CrabTrap_15-5ef0884c                     |                 1 |                  0 |
| cmik_apilix_12-0c34439a                         |                 5 |                  4 |
| gagneurlab_PROTRIDER_10-b462b109                |                 5 |                  3 |
| konturio_disaster-ninja-fe_1230-d169e9da        |                 3 |                  4 |
| mheuss_chronicle_14-04ac4c02                    |                 0 |                  1 |

**Grounded recall (per pull request)** — the pull requests that disagree:

| Pull request                                    |   Recorded baseline |  Old arm, re-judged |
| ----------------------------------------------- | ------------------: | ------------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03          | 0.14285714285714285 | 0.07142857142857142 |
| NCATSTranslator_translator-ingests_336-efb31e9c | 0.23529411764705882 | 0.35294117647058826 |
| ardevd_jadx-collaboration_3-853179dc            |  0.2222222222222222 |  0.4444444444444444 |
| brexhq_CrabTrap_15-5ef0884c                     |              0.0625 |                   0 |
| cmik_apilix_12-0c34439a                         |  0.1388888888888889 |  0.1111111111111111 |
| gagneurlab_PROTRIDER_10-b462b109                | 0.23809523809523808 | 0.14285714285714285 |
| konturio_disaster-ninja-fe_1230-d169e9da        | 0.23076923076923078 |  0.3076923076923077 |
| mheuss_chronicle_14-04ac4c02                    |                   0 |                 0.1 |

The judge's classifier answered the unmatched candidates `fp` (3), `tp` (21) — the prompt's own vocabulary, with no label outside it, so the novel_tp / novel_fp split is sound under this judge and is reported with the other metrics.

## The metrics

| Metric                                    | recorded baseline (judge: claude-sonnet-5) | old arm, re-judged (same judge) | new arm, plan pipeline (same judge) | delta (new arm − old arm, one judge) |
| ----------------------------------------- | -----------------------------------------: | ------------------------------: | ----------------------------------: | -----------------------------------: |
| PRs                                       |                                         25 |                              25 |                                  25 |                                   +0 |
| Golden TP entries                         |                                        352 |                             352 |                                 352 |                                   +0 |
| Candidates emitted                        |                                         75 |                              75 |                                 135 |                                  +60 |
| Grounded recall (micro, the compared PRs) |                                      0.145 |                           0.148 |                               0.105 |                               -0.043 |
| Coverage misses (class b)                 |                                        144 |                             144 |                                 177 |                                  +33 |
| Matching misses (class c)                 |                                         58 |                              58 |                                 114 |                                  +56 |
| Scope misses (class a)                    |                                          5 |                               5 |                                   5 |                                   +0 |
| On-file, other issue (class d)            |                                         94 |                              93 |                                  19 |                                  -74 |

## The coverage verdict

**The coverage-miss class (b) GREW:** 144 under the reference arm, 177 under the new arm (+33). The matching-miss class (c) went 58 to 114 (+56); the two together — every changed-file golden entry the review did not cover — went 202 to 291 (+89).

The reference arm is the **old arm, re-judged (same judge)**; the new arm is the **new arm, plan pipeline (same judge)**.

Across the compared pull requests, 45 golden entr(ies) the reference arm covered and the new arm did not, and 30 the new arm covered and the reference arm did not.

### What the plan dropped, and what it gained

A golden entry is named by its pull request, its file and its line. A dropped entry is one the reference arm's candidate covered and the new arm's did not.

**AA-Factory_aafactory-prototype_17-a1978cb7**

| Dropped   | File                                              | Line | Category    |
| --------- | ------------------------------------------------- | ---: | ----------- |
| golden #0 | `aafactory/src/tests/test_chat/test_mock_chat.py` |    1 | reliability |
| golden #2 | `aafactory/src/tests/test_chat/test_mock_chat.py` |   32 | testing     |

| Gained    | File                                              | Line | Category        |
| --------- | ------------------------------------------------- | ---: | --------------- |
| golden #8 | `aafactory/src/tests/test_chat/test_mock_chat.py` |   24 | maintainability |

**AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03**

| Dropped   | File                                           | Line | Category         |
| --------- | ---------------------------------------------- | ---: | ---------------- |
| golden #1 | `src/main/java/seedu/address/model/Model.java` |  167 | api-architecture |

**DisciplinedSoftware_Codebase-Conversion_1-4b46d68c**

| Dropped    | File                                   | Line | Category    |
| ---------- | -------------------------------------- | ---: | ----------- |
| golden #4  | `fortran_to_rust/test_harness.py`      |  672 | correctness |
| golden #37 | `fortran_to_rust/benchmarker.py`       |  183 | correctness |
| golden #42 | `fortran_to_rust/strategies/hybrid.py` |   97 | correctness |
| golden #43 | `fortran_to_rust/test_harness.py`      |  553 | correctness |
| golden #45 | `fortran_to_rust/benchmarker.py`       |  183 | correctness |

**NCATSTranslator_translator-ingests_336-efb31e9c**

| Dropped   | File                                             | Line | Category    |
| --------- | ------------------------------------------------ | ---: | ----------- |
| golden #0 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  413 | correctness |
| golden #1 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  167 | correctness |
| golden #2 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  257 | correctness |
| golden #3 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  331 | correctness |
| golden #4 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |   97 | correctness |
| golden #5 | `src/translator_ingest/ingests/gtopdb/gtopdb.py` |  138 | correctness |

**PaulStSmith_figlet-comment-generator_32-1d0b6642**

| Dropped   | File                                        | Line | Category    |
| --------- | ------------------------------------------- | ---: | ----------- |
| golden #0 | `FIGLet.VSCodeExtension/src/BannerUtils.ts` |   62 | correctness |
| golden #9 | `.github/workflows/publish-figlet-ts.yml`   |    8 | reliability |

**PierreJanineh_TechDebtMCP_135-16a54f0f**

| Gained    | File                            | Line | Category         |
| --------- | ------------------------------- | ---: | ---------------- |
| golden #1 | `src/core/customRulesEngine.ts` |   32 | correctness      |
| golden #4 | `src/core/customRulesEngine.ts` |   32 | api-architecture |
| golden #5 | `src/core/customRulesEngine.ts` |  255 | correctness      |
| golden #7 | `src/core/customRulesEngine.ts` |  235 | maintainability  |

**allan-mobley-jr_gimmes_468-e1477f8b**

| Gained    | File                               | Line | Category    |
| --------- | ---------------------------------- | ---: | ----------- |
| golden #2 | `src/gimmes/strategy/staleness.py` |   80 | correctness |

**ardevd_jadx-collaboration_3-853179dc**

| Dropped   | File                                                     | Line | Category    |
| --------- | -------------------------------------------------------- | ---: | ----------- |
| golden #2 | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |  550 | reliability |

| Gained     | File                                                     | Line | Category    |
| ---------- | -------------------------------------------------------- | ---: | ----------- |
| golden #1  | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |  645 | correctness |
| golden #12 | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |   44 | reliability |
| golden #13 | `src/main/kotlin/uk/oshawk/jadx/collaboration/Plugin.kt` |   50 | reliability |

**brianc_node-postgres_3650-b922f0dd**

| Dropped   | File                        | Line | Category    |
| --------- | --------------------------- | ---: | ----------- |
| golden #0 | `packages/pg/lib/client.js` |  653 | correctness |

| Gained    | File                        | Line | Category        |
| --------- | --------------------------- | ---: | --------------- |
| golden #3 | `packages/pg-pool/index.js` |  218 | correctness     |
| golden #4 | `packages/pg/lib/client.js` |  709 | correctness     |
| golden #5 | `packages/pg/lib/client.js` |  209 | maintainability |

**cmik_apilix_12-0c34439a**

| Dropped    | File                                              | Line | Category    |
| ---------- | ------------------------------------------------- | ---: | ----------- |
| golden #3  | `client/src/utils/syncEngine.ts`                  |   49 | correctness |
| golden #19 | `client/src/utils/sync/s3Adapter.ts`              |   20 | correctness |
| golden #27 | `client/src/utils/storageDriver.ts`               |  185 | security    |
| golden #33 | `client/src/components/WorkspaceManagerModal.tsx` |  287 | correctness |

| Gained     | File                                              | Line | Category    |
| ---------- | ------------------------------------------------- | ---: | ----------- |
| golden #9  | `client/src/components/WorkspaceManagerModal.tsx` |   87 | reliability |
| golden #34 | `client/src/components/WorkspaceManagerModal.tsx` |  101 | correctness |
| golden #40 | `client/src/components/WorkspaceManagerModal.tsx` |   92 | security    |

**gagneurlab_PROTRIDER_10-b462b109**

| Dropped    | File                                  | Line | Category         |
| ---------- | ------------------------------------- | ---: | ---------------- |
| golden #0  | `src/protrider/model/model_helper.py` |   75 | correctness      |
| golden #16 | `src/protrider/pipeline.py`           |  509 | correctness      |
| golden #20 | `src/protrider/stats.py`              |   34 | api-architecture |

| Gained     | File                        | Line | Category    |
| ---------- | --------------------------- | ---: | ----------- |
| golden #26 | `src/protrider/pipeline.py` |   32 | correctness |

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
| golden #14 | `src/core/logical_layers/renderers/GenericRenderer.ts`      |  238 | correctness |
| golden #16 | `src/core/logical_layers/renderers/GenericRenderer.test.ts` |   48 | testing     |
| golden #17 | `src/core/logical_layers/renderers/GenericRenderer.test.ts` |   18 | testing     |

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
| golden #29 | `services/copilot-review-mcp/internal/auth/handler.go` |   90 | security    |
| golden #31 | `docker-compose.yml`                                   |   58 | reliability |

| Gained     | File                                                   | Line | Category    |
| ---------- | ------------------------------------------------------ | ---: | ----------- |
| golden #0  | `services/copilot-review-mcp/internal/auth/session.go` |  111 | security    |
| golden #26 | `services/copilot-review-mcp/internal/auth/handler.go` |   46 | testing     |
| golden #27 | `services/copilot-review-mcp/internal/auth/handler.go` |  216 | reliability |

**sdsykes_fastimage_165-8fc7cd32**

| Gained     | File                                      | Line | Category         |
| ---------- | ----------------------------------------- | ---: | ---------------- |
| golden #0  | `lib/fastimage/fastimage.rb`              |  257 | performance      |
| golden #1  | `lib/fastimage/fastimage_parsing/jpeg.rb` |   35 | reliability      |
| golden #2  | `lib/fastimage/fastimage_parsing/exif.rb` |   88 | reliability      |
| golden #3  | `lib/fastimage/fastimage_parsing/exif.rb` |   76 | performance      |
| golden #6  | `lib/fastimage/fastimage_parsing/jpeg.rb` |   45 | api-architecture |
| golden #10 | `lib/fastimage/fastimage_parsing/jpeg.rb` |   34 | correctness      |
| golden #12 | `lib/fastimage/fastimage.rb`              |  454 | maintainability  |
| golden #23 | `lib/fastimage/fastimage.rb`              |  198 | api-architecture |
| golden #25 | `lib/fastimage/fastimage_parsing/jpeg.rb` |   51 | reliability      |

**superhighfives_pika_200-b227aff0**

| Dropped    | File                                   | Line | Category    |
| ---------- | -------------------------------------- | ---: | ----------- |
| golden #1  | `Pika/Services/Eyedroppers.swift`      |  284 | correctness |
| golden #19 | `Pika/Views/NavigationMenuItems.swift` |  101 | correctness |

| Gained    | File                              | Line | Category    |
| --------- | --------------------------------- | ---: | ----------- |
| golden #0 | `Pika/Services/Eyedroppers.swift` |   81 | correctness |

**superyyrrzz_ForgeMap_106-2f3977ed**

| Dropped    | File                                       | Line | Category      |
| ---------- | ------------------------------------------ | ---: | ------------- |
| golden #13 | `docfx/templates/forgemap/public/main.css` |  124 | accessibility |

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
| Ran the plan (the new shape)             |             4 |        59 |      25 |      53 |   +28 |    0.424 |    0.898 |
| Fell back (the old shape, the new model) |            21 |       293 |     119 |     124 |    +5 |    0.406 |    0.423 |

The rate is the coverage-miss class over the golden TP entries: the share of the corpus's changed-file golden findings the review did not cover.

**The coverage-miss class grew on BOTH groups, and the plan group grew much the faster.** The fallback pull requests — the old shape on the new arm's model — grew by +5 entries and their rate moved from 0.406 to 0.423. The plan pull requests grew by +28 entries and their rate moved from 0.424 to 0.898. So the reviewer's model accounts for part of the growth and the plan for the rest, and the plan's share is the larger one — but the two groups are different pull requests, so this is a decomposition, not a controlled experiment, and the split between the model and the shape is not exact.

## The cost metrics

| Metric                    | recorded baseline (judge: claude-sonnet-5) | old arm, re-judged (same judge) | new arm, plan pipeline (same judge) | delta (new arm − old arm, one judge) |
| ------------------------- | -----------------------------------------: | ------------------------------: | ----------------------------------: | -----------------------------------: |
| Model calls per review    |                               not recorded |                    not recorded |                               144.1 |                                  n/a |
| Tokens per review (total) |                               not recorded |                    not recorded |                         1,545,001.4 |                                  n/a |
| Wall clock per review (s) |                                      233.8 |                           233.8 |                               449.6 |                               +215.8 |

- **Model calls per review** — recorded baseline (judge: claude-sonnet-5): not recorded — the run wrote no cost accounting; old arm, re-judged (same judge): not recorded — the run wrote no cost accounting; new arm, plan pipeline (same judge): the run's cost accounting (model_calls)
- **Tokens per review (total)** — recorded baseline (judge: claude-sonnet-5): not recorded — the findings files carry no total_tokens (usage keys: ['time_in_ms']); old arm, re-judged (same judge): not recorded — the findings files carry no total_tokens (usage keys: ['time_in_ms']); new arm, plan pipeline (same judge): the findings files' usage.total_tokens
- **Wall clock per review (s)** — recorded baseline (judge: claude-sonnet-5): the findings files' usage.time_in_ms (in seconds); old arm, re-judged (same judge): the findings files' usage.time_in_ms (in seconds); new arm, plan pipeline (same judge): the findings files' usage.time_in_ms (in seconds)

The two cost rows above are the runner's own cost accounting (the artifact the adapter writes). The run log's completion records hold every model call the run made, and they are higher: the accounting sums the lens rows, the decision rows and five named orchestrator stage rows, and two stages that make model calls of their own — the adversary-traps pass and the STE polisher — carry no row in that sum. The run log's numbers are the complete ones, and the accounting's are the runner's own.

| Metric                                                    |                                                       New arm, from the run log |
| --------------------------------------------------------- | ------------------------------------------------------------------------------: |
| Model calls per review (the run log's completion records) |                                                                           173.4 |
| &nbsp;&nbsp;source                                        | the run log's completion records (one line per model call, with its step count) |
| Tokens per review (the run log's completion records)      |                                                                     1,935,830.0 |
| &nbsp;&nbsp;source                                        |              the run log's completion records (the provider's own token counts) |

### The two shapes, on one model

The plan pull requests and the fallback pull requests ran in the SAME run, on the SAME model. The fallback group ran the old shape — the chunk partition and the skill dispatch — so the two rows are the new shape's cost against the old shape's cost with the reviewer model held constant. It is the only cost comparison here that holds the model still.

| Group                        | Pull requests | Model invocations per review | Model steps per review | Tokens per review |
| ---------------------------- | ------------: | ---------------------------: | ---------------------: | ----------------: |
| Ran the plan (the new shape) |             4 |                          6.5 |                   52.2 |           714,116 |
| Fell back (the old shape)    |            21 |                         17.3 |                  196.5 |         2,168,538 |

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
- **old arm, re-judged (same judge)** — `docs/bench-eval-20261204-004402/old-arm`
  - class counts: `docs/bench-eval-20261204-004402/old-arm/analysis/coverage-map.json` (the baseline's classify.py output)
  - grounded recall: `docs/bench-eval-20261204-004402/old-arm/analysis/coverage-map.json` — the covered golden TP entries over the golden TP entries, over the compared pull requests
  - recorded micro recall (the whole run): `docs/bench-eval-20261204-004402/old-arm/scoring/results.json` → micro.overall.grounded_recall = 0.14772727272727273
  - tables: `docs/bench-eval-20261204-004402/old-arm/analysis/tables.md` (the baseline's make_tables.py output)
- **new arm, plan pipeline (same judge)** — `docs/bench-eval-20261204-004402`
  - class counts: `docs/bench-eval-20261204-004402/analysis/coverage-map.json` (the baseline's classify.py output)
  - grounded recall: `docs/bench-eval-20261204-004402/analysis/coverage-map.json` — the covered golden TP entries over the golden TP entries, over the compared pull requests
  - recorded micro recall (the whole run): `docs/bench-eval-20261204-004402/scoring/results.json` → micro.overall.grounded_recall = 0.10511363636363637
  - tables: `docs/bench-eval-20261204-004402/analysis/tables.md` (the baseline's make_tables.py output)
