# boop: the documented defaults the code disagrees with

28 distinct claims.

| Variable | Documented | The code | Agrees |
| --- | --- | --- | --- |
| `BOOP_STE_MAX_DRIFT` | 0 | 0 (apps/runner/src/lib/config.ts:173) | apps/k8s/base/runner-config/skills/boop/resources/output-format.md:162 |
| `BOOP_STE_MAX_ITERATIONS` | 3 | 3 (apps/runner/src/lib/config.ts:174) | apps/k8s/base/runner-config/skills/boop/resources/output-format.md:163 |
| `BOOP_BENCH_EMISSION` | full | full (adapter default) (apps/runner/scripts/bench-local.ts:745) | apps/runner/README.md:75 |
| `BOOP_LLM_PROVIDER` | openrouter | openrouter (apps/receiver/cmd/receiver/main.go:292) | apps/runner/README.md:178 |
| `BOOP_STE_LINT_ENABLED` | 1 | no visible default | apps/runner/README.md:184 |
| `BOOP_DECISIONS_ENABLED` | 1 | null (apps/runner/src/lib/freeze.ts:208) | apps/runner/README.md:185 |
| `BOOP_DECISION_MODEL` | typesafe/jev-1.13 | null (apps/runner/src/lib/config.ts:678) | apps/runner/README.md:186 |
| `BOOP_META_REVIEW_PASSES` | 2 | 2 (apps/runner/src/lib/config.ts:287) | docs/README.md:107 |
| `BOOP_AUTOFIX_MAX_ITERATIONS` | 4 | 4 (apps/runner/src/lib/config.ts:187) | docs/operations.md:268 |
| `BOOP_CHUNK_MAX_LINES` | 800 | 800 (apps/runner/src/lib/chunking.ts:79) | docs/runner.md:626 |
| `BOOP_CHUNK_MAX_CHUNKS` | 6 | 6 (apps/runner/src/lib/chunking.ts:80) | docs/runner.md:627 |
| `BOOP_VALIDATE_ENABLED` | 1 | no visible default | docs/runner.md:1309 |
| `BOOP_CHECKPOINT_ENABLED` | 1 | no visible default | docs/runner.md:1310 |
| `BOOP_ADVERSARY_ENABLED` | 1 | no visible default | docs/runner.md:1311 |
| `BOOP_AUTOFIX_DEADLINE_MS` | 1200000 | 1200000 (apps/runner/src/lib/config.ts:186) | docs/runner.md:1320 |
| `BOOP_AUTOFIX_MAX_FILES` | 10 | 10 (apps/runner/src/lib/config.ts:188) | docs/runner.md:1322 |
| `BOOP_AUTOFIX_MAX_LINES` | 200 | 200 (apps/runner/src/lib/config.ts:189) | docs/runner.md:1323 |
| `BOOP_RUNNER_CALL_TIMEOUT_MS` | 1500000 | 1500000 (apps/runner/src/lib/config.ts:59) | docs/runner.md:1324 |
| `BOOP_EXPERT_TIMEOUT_MS` | 15 min | 900000 (apps/runner/src/lib/config.ts:79) | docs/runner.md:1325 |
| `BOOP_WALKTHROUGH_TIMEOUT_MS` | 10 min | 600000 (apps/runner/src/lib/config.ts:122) | docs/runner.md:1327 |
| `BOOP_STEP_CAP` | 25 | 25 (apps/runner/src/lib/config.ts:70) | docs/runner.md:1328 |
| `BOOP_MAX_OUTPUT_TOKENS` | 100k | 100000 (apps/runner/src/lib/config.ts:257) | docs/runner.md:1329 |
| `BOOP_CACHE_CAP_MB` | 256 | 256 (apps/runner/src/lib/cache-prep.ts:43) | docs/runner.md:1332 |
| `BOOP_SELECT_MAX_LINES` | 1500 | null (apps/runner/src/lib/freeze.ts:223) | docs/runner.md:1342 |
| `BOOP_CHUNK_TIME_BUDGET_MS` | 1200000 | null (apps/runner/src/lib/freeze.ts:197) | docs/runner.md:1343 |
| `BOOP_CHUNK_MAX_FILES` | 20 | 20 (apps/runner/src/lib/chunking.ts:78) | docs/runner.md:1345 |
| `BOOP_BENCH_WALL_CLOCK_MS` | 25 minutes | no visible default | docs/runner.md:3974 |
| `BOOP_STE_MAX_ITERATIONS` | 5 | 3 (apps/runner/src/lib/config.ts:174) | docs/workflow-engine.md:72 |
