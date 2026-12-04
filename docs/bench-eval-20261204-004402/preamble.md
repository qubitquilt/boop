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
