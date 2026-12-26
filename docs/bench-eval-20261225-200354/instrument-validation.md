## Is the judge a valid instrument?

**The judge reproduces the recorded baseline's coverage-miss class on every pull request, and does not reproduce the other metrics on every pull request.** The coverage-miss class — the metric the exit criterion names — agrees on 25/25 pull requests. The matching-miss class agrees on 18/25 and the grounded recall on 16/25; the pull requests that disagree are named below with their numbers. The A/B is therefore a comparison under an instrument that reproduces the reference measurement ON THE COVERAGE-MISS CLASS, and one that does not reproduce it on the matching-miss class or on the grounded recall: the coverage verdict below is the stronger of the two, and the recall comparison is the weaker. The recorded baseline's own numbers (judged by a different model) are a reference, not a control.

The old arm's own findings files, re-judged with this comparison's judge (`openrouter/qwen/qwen3-coder-30b-a3b-instruct`), are compared against the recorded baseline's committed classification, per pull request. A disagreement means the instrument does not reproduce the reference measurement on that pull request.

| Metric                             |      Agreement | Disagreeing pull requests |
| ---------------------------------- | -------------: | ------------------------- |
| Scope misses (class a)             | 25/25 (100.0%) | 0                         |
| Coverage misses (class b)          | 25/25 (100.0%) | 0                         |
| Matching misses (class c)          |  18/25 (72.0%) | 7                         |
| On-file, other issue (class d)     |  16/25 (64.0%) | 9                         |
| Golden TP entries covered          |  16/25 (64.0%) | 9                         |
| Grounded recall (per pull request) |  16/25 (64.0%) | 9                         |

Over the 25 pull request(s) the two arms share.

### Every pull request that disagrees

**Matching misses (class c)**

| Pull request                           | Recorded baseline | Old arm, re-judged |
| -------------------------------------- | ----------------: | -----------------: |
| AY2526S2-CS2103T-W14-3_tp_152-e0a9ce03 |                 0 |                  2 |
| allan-mobley-jr_gimmes_468-e1477f8b    |                 0 |                  2 |
| ardevd_jadx-collaboration_3-853179dc   |                 6 |                  0 |
| brianc_node-postgres_3650-b922f0dd     |                 2 |                  0 |
| gagneurlab_PROTRIDER_10-b462b109       |                 9 |                 11 |
| sdsykes_fastimage_165-8fc7cd32         |                 4 |                  0 |
| superyyrrzz_ForgeMap_106-2f3977ed      |                13 |                 12 |

**On-file, other issue (class d)**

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

**Golden TP entries covered**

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

**Grounded recall (per pull request)**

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

### The label vocabulary the judge used

The judge's classifier answered the unmatched candidates with `fp` (2), `tp` (21) — the prompt's own vocabulary, with no label outside it. The novel_tp / novel_fp split is therefore sound under this judge, and it is reported with the other metrics.

### The novel_tp / novel_fp split

|                     | Recorded baseline | Old arm, re-judged |
| ------------------- | ----------------: | -----------------: |
| novel_tp candidates |                20 |                 21 |
| novel_fp candidates |                 4 |                  2 |

The recorded baseline's judge split the unmatched candidates 20 novel-TP / 4 novel-FP; this judge split the same candidates 21 / 2. This judge answers with the prompt's own labels, so the split is read as it is recorded — no normalization is applied — and the difference is the judge's judgement about the findings, not a label mapping. The split is reported with the other metrics and is not excluded.
