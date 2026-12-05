# Agent Effectiveness: boop

**82/100**, Level 3 (Actionable)

Input digest: `sha256:a6d46d5acd88c71906559b6040265d2c`

## What blocks the next level

- **Load-bearing documents are reachable from the entry documents**: 4 unreachable load-bearing document(s)


## Pillars

| Pillar | Score | Weight | Checks | Note |
| --- | --- | --- | --- | --- |
| orientation | 75 | 0.20 | 3/4 |  |
| accuracy | 69 | 0.35 | 6/8 |  |
| actionability | 100 | 0.20 | 3/3 |  |
| coverage | 100 | 0.15 | 3/3 |  |
| comprehension | not measured | 0.10 | 0/0 | no checks defined |


## Checks

| Check | Result | Detail |
| --- | --- | --- |
| link-integrity-always | pass | all links in always-loaded documents resolve |
| link-anchor-always | pass | all anchors in always-loaded documents exist |
| path-missing-always | pass | all paths in always-loaded documents exist |
| path-missing-rate | pass | 138 per 1000 path claims (threshold 320) |
| path-ambiguous-rate | pass | 85 per 1000 path claims (threshold 114) |
| command-claim-always | pass | all commands in always-loaded documents resolve |
| entry-present | pass | root document(s): AGENTS.md, README.md |
| agent-entry-file | pass | agent guide(s): AGENTS.md |
| entry-size | pass | all entry files within 15-300 lines |
| entry-duplication | n/a | no duplicated entry files |
| entry-reachability | FAIL | 4 unreachable load-bearing document(s) |
| env-documented | FAIL | 30/196 configuration variables undocumented (15%) |
| setup-commands-resolve | pass | every documented command resolves (4 in archived documents, reported and not counted) |
| build-test-targets | pass | build=true test=true |
| lint-command-declared | pass | lint=true |
| service-documented | pass | all 8 service(s) described |
| surface-documented | pass | all 11 package(s) described |
| assumption-register | pass | declared in docs/adrs/ADR-COMPETITIVE-A-01-tier-three-decisions.2026-10-16.md |
| env-required-documented | FAIL | 2 of the 33 required configuration variables undocumented: BOOP_RETRO_RUN_ID, BOOP_RUNNER_NODE_SELECTOR |


## Findings

### entry-reachability

4 unreachable load-bearing document(s)

- `apps/cli/README.md`: load-bearing document is not reachable from the entry documents

- `chart/boop-db/README.md`: load-bearing document is not reachable from the entry documents

- `packages/api-client/README.md`: load-bearing document is not reachable from the entry documents

- `packages/ui/README.md`: load-bearing document is not reachable from the entry documents



### env-documented

30/196 configuration variables undocumented (15%)



### env-required-documented

2 of the 33 required configuration variables undocumented: BOOP_RETRO_RUN_ID, BOOP_RUNNER_NODE_SELECTOR

- `apps/runner/src/lib/retro/run.ts`: BOOP_RETRO_RUN_ID is required (0.91) and is named in no document

- `apps/receiver/cmd/receiver/main.go`: BOOP_RUNNER_NODE_SELECTOR is required (0.70) and is named in no document




## Coverage

| Measured | Count |
| --- | --- |
| files | 15080 |
| documents | 160 |
| links | 539 |
| anchors | 89 |
| path claims | 1207 |
| commands | 2160 |
| configuration variables | 196 |
| services | 8 |
| packages | 11 |
| checks evaluated | 18/19 |


## Not measured

- comprehension: no checks defined



## Calibration

Calibration set `qubitquilt-18` (18 repositories).

Moving any single pillar weight by +/-20% changes the score by at most 2 points.

- `BAND_WEIGHTS.surface` = 0.4 (prior). Replaced by: agent pilot: P(surface README loaded per task)

- `BAND_WEIGHTS.active` = 0.25 (prior). Replaced by: agent pilot: P(active doc loaded per task)

- `BAND_WEIGHTS.archive` = 0.05 (prior). Replaced by: agent pilot: P(historical doc loaded per task)


## Thresholds

| Threshold | Value | Source |
| --- | --- | --- |
| missing paths per 1000 | 320 | p75 of the measured distribution across 18 qubitquilt repositories (2026-12-05) |
| ambiguous paths per 1000 | 114 | p75 of the measured distribution across 18 qubitquilt repositories (2026-12-05) |
| entry file lines | 15-300 | measured root document sizes: median 107 lines, largest 300 across the calibration set |
| entry duplicate ratio | 0.9 | overlap coefficient; SupaControl CLAUDE.md and GEMINI.md measured at 99.3 percent identical |
| env blocker percent | 50 | policy: an undocumented majority of configuration makes setup impossible |

## Decision tier

The decision model answered, chosen by the labelled set.

31 of the 33 configuration variables the code cannot run without are documented. The model was typesafe/jev-1.14, and the decision cost $0.0059.
