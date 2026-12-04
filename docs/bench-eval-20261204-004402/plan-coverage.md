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
