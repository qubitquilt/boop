## The run's own cost, per pull request

Read from the run log's `completion` records: one line per model call, with the step count (the agent-loop steps of that call) and the tokens the provider reported. The runner's own cost accounting file quotes a lower number, because it sums the lens, decision and named-stage telemetry rows and two stages that make model calls of their own carry no row in that sum.

| Pull request                               | Model calls | Calls |  Prompt tokens | Completion tokens |   Total tokens |
| ------------------------------------------ | ----------: | ----: | -------------: | ----------------: | -------------: |
| AA-Factory/aafactory-prototype#17          |         231 |    17 |        559,783 |            17,643 |        577,426 |
| AY2526S2-CS2103T-W14-3/tp#152              |         140 |    20 |      1,411,552 |            18,342 |      1,429,894 |
| DisciplinedSoftware/Codebase-Conversion#1  |         216 |    16 |      1,799,275 |            19,071 |      1,818,346 |
| Marvell-Consulting/statswales-frontend#626 |          27 |     5 |        230,374 |             2,764 |        233,138 |
| NCATSTranslator/translator-ingests#336     |         220 |    14 |      1,458,104 |            20,132 |      1,478,236 |
| PaulStSmith/figlet-comment-generator#32    |         230 |    19 |      4,103,324 |            20,728 |      4,124,052 |
| PierreJanineh/TechDebtMCP#135              |         136 |    19 |      1,936,287 |            16,779 |      1,953,066 |
| allan-mobley-jr/gimmes#468                 |         266 |    18 |      3,054,407 |            24,119 |      3,078,526 |
| ardevd/jadx-collaboration#3                |         140 |    20 |      1,079,817 |            24,609 |      1,104,426 |
| brexhq/CrabTrap#15                         |         157 |    19 |      3,270,143 |            20,033 |      3,290,176 |
| brianc/node-postgres#3650                  |         100 |    16 |        795,913 |            14,471 |        810,384 |
| cmik/apilix#12                             |         220 |    15 |      2,667,284 |            22,523 |      2,689,807 |
| gagneurlab/PROTRIDER#10                    |         221 |    16 |      1,637,205 |            16,078 |      1,653,283 |
| k1LoW/gh-copilot-review#9                  |         130 |    19 |        921,602 |            14,870 |        936,472 |
| konturio/disaster-ninja-fe#1230            |          17 |     5 |         45,722 |             1,721 |         47,443 |
| mheuss/chronicle#14                        |         170 |    15 |      2,039,568 |            18,156 |      2,057,724 |
| renedierking/LANdalf#88                    |         113 |    19 |        590,833 |            11,096 |        601,929 |
| scotthamilton77/agents-config#1            |         132 |    10 |      2,416,625 |            11,819 |      2,428,444 |
| scottlz0310/Mcp-Docker#29                  |          98 |    18 |        915,971 |            13,802 |        929,773 |
| sdsykes/fastimage#165                      |         149 |    15 |        825,114 |            12,004 |        837,118 |
| simnaut/emdash#2                           |         471 |    16 |      5,919,023 |            21,580 |      5,940,603 |
| superhighfives/pika#200                    |         204 |    18 |      2,158,287 |            20,235 |      2,178,522 |
| superyyrrzz/ForgeMap#106                   |          33 |     6 |        145,696 |             1,741 |        147,437 |
| vanyastaff/nebula#224                      |         254 |    19 |      2,443,196 |            23,874 |      2,467,070 |
| wirechat/wirechat#183                      |         261 |    16 |      5,565,036 |            17,419 |      5,582,455 |
| **total**                                  |    **4336** |       | **47,990,141** |       **405,609** | **48,395,750** |

Mean over the 25 pull request(s): 173.4 model calls and 1,935,830 tokens per review.
