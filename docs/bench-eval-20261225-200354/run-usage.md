## The run's own cost, per pull request

Read from the run log's `completion` records: one line per model call, with the step count (the agent-loop steps of that call) and the tokens the provider reported. The runner's own cost accounting file quotes a lower number, because it sums the lens, decision and named-stage telemetry rows and two stages that make model calls of their own carry no row in that sum.

| Pull request                               | Model calls | Calls |  Prompt tokens | Completion tokens |   Total tokens |
| ------------------------------------------ | ----------: | ----: | -------------: | ----------------: | -------------: |
| AA-Factory/aafactory-prototype#17          |         290 |    16 |      2,465,833 |            24,680 |      2,490,513 |
| AY2526S2-CS2103T-W14-3/tp#152              |          35 |    10 |        607,911 |             9,625 |        617,536 |
| DisciplinedSoftware/Codebase-Conversion#1  |          54 |     6 |        839,594 |             4,194 |        843,788 |
| Marvell-Consulting/statswales-frontend#626 |         165 |    17 |      3,236,768 |            15,938 |      3,252,706 |
| NCATSTranslator/translator-ingests#336     |         196 |    13 |      3,162,597 |            17,350 |      3,179,947 |
| PaulStSmith/figlet-comment-generator#32    |         361 |    21 |      8,643,679 |            30,045 |      8,673,724 |
| PierreJanineh/TechDebtMCP#135              |          23 |     5 |        325,191 |             4,987 |        330,178 |
| allan-mobley-jr/gimmes#468                 |          13 |     6 |        127,258 |             3,884 |        131,142 |
| ardevd/jadx-collaboration#3                |         171 |    15 |      2,316,154 |            22,148 |      2,338,302 |
| brexhq/CrabTrap#15                         |          20 |     6 |        291,336 |             5,336 |        296,672 |
| brianc/node-postgres#3650                  |         110 |    13 |      1,776,774 |            12,664 |      1,789,438 |
| cmik/apilix#12                             |         122 |    11 |      2,412,410 |            13,278 |      2,425,688 |
| gagneurlab/PROTRIDER#10                    |          51 |    11 |        828,719 |            14,992 |        843,711 |
| k1LoW/gh-copilot-review#9                  |          19 |     7 |        123,845 |             3,767 |        127,612 |
| konturio/disaster-ninja-fe#1230            |          10 |     4 |         50,817 |               818 |         51,635 |
| mheuss/chronicle#14                        |          57 |    10 |      1,422,052 |            19,219 |      1,441,271 |
| renedierking/LANdalf#88                    |         128 |    18 |      1,010,736 |            11,337 |      1,022,073 |
| scotthamilton77/agents-config#1            |         107 |    17 |      2,485,201 |            12,263 |      2,497,464 |
| scottlz0310/Mcp-Docker#29                  |          39 |     6 |        564,427 |             5,664 |        570,091 |
| sdsykes/fastimage#165                      |         104 |    11 |      2,069,075 |            14,713 |      2,083,788 |
| simnaut/emdash#2                           |         119 |    16 |      3,087,923 |            17,264 |      3,105,187 |
| superhighfives/pika#200                    |         122 |    16 |      2,880,164 |            17,129 |      2,897,293 |
| superyyrrzz/ForgeMap#106                   |          99 |    16 |      1,194,113 |             8,208 |      1,202,321 |
| vanyastaff/nebula#224                      |          85 |     6 |      1,319,034 |             6,929 |      1,325,963 |
| wirechat/wirechat#183                      |          74 |     8 |      1,316,868 |            23,400 |      1,340,268 |
| **total**                                  |    **2574** |       | **44,558,479** |       **319,832** | **44,878,311** |

Mean over the 25 pull request(s): 103.0 model calls and 1,795,132 tokens per review.
