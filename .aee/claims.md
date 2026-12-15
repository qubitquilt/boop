# boop: the documented defaults the code disagrees with

28 distinct claims.

| Variable | Documented | The code | Agrees |
| --- | --- | --- | --- |
| `BOOP_META_REVIEW_PASSES` | 2 | 2 (apps/runner/src/lib/config.ts:287) | PERSONAS-AND-SKILLS.md:328 |
| `BOOP_STE_MAX_DRIFT` | 0 | 0 (apps/runner/src/lib/config.ts:173) | apps/k8s/base/runner-config/skills/boop/resources/output-format.md:162 |
| `BOOP_STE_MAX_ITERATIONS` | 3 | 3 (apps/runner/src/lib/config.ts:174) | apps/k8s/base/runner-config/skills/boop/resources/output-format.md:163 |
| `BOOP_BENCH_EMISSION` | full | full (adapter default) (apps/runner/scripts/bench-local.ts:772) | apps/runner/README.md:75 |
| `BOOP_LLM_PROVIDER` | openrouter | openrouter (apps/receiver/cmd/receiver/main.go:293) | apps/runner/README.md:178 |
| `BOOP_STE_LINT_ENABLED` | 1 | no visible default | apps/runner/README.md:184 |
| `BOOP_DECISIONS_ENABLED` | 1 | null (apps/runner/src/lib/freeze.ts:208) | apps/runner/README.md:185 |
| `BOOP_DECISION_MODEL` | typesafe/jev-1.13 | null (apps/runner/src/lib/config.ts:682) | apps/runner/README.md:186 |
| `BOOP_AUTOFIX_MAX_ITERATIONS` | 4 | 4 (apps/runner/src/lib/config.ts:187) | docs/operations.md:268 |
| `BOOP_CHUNK_MAX_LINES` | 800 | 800 (apps/runner/src/lib/chunking.ts:79) | docs/runner.md:701 |
| `BOOP_CHUNK_MAX_CHUNKS` | 6 | 6 (apps/runner/src/lib/chunking.ts:80) | docs/runner.md:702 |
| `BOOP_VALIDATE_ENABLED` | 1 | no visible default | docs/runner.md:1474 |
| `BOOP_CHECKPOINT_ENABLED` | 1 | no visible default | docs/runner.md:1475 |
| `BOOP_ADVERSARY_ENABLED` | 1 | no visible default | docs/runner.md:1476 |
| `BOOP_AUTOFIX_DEADLINE_MS` | 1200000 | 1200000 (apps/runner/src/lib/config.ts:186) | docs/runner.md:1485 |
| `BOOP_AUTOFIX_MAX_FILES` | 10 | 10 (apps/runner/src/lib/config.ts:188) | docs/runner.md:1487 |
| `BOOP_AUTOFIX_MAX_LINES` | 200 | 200 (apps/runner/src/lib/config.ts:189) | docs/runner.md:1488 |
| `BOOP_RUNNER_CALL_TIMEOUT_MS` | 1500000 | 1500000 (apps/runner/src/lib/config.ts:59) | docs/runner.md:1489 |
| `BOOP_EXPERT_TIMEOUT_MS` | 15 min | 900000 (apps/runner/src/lib/config.ts:79) | docs/runner.md:1490 |
| `BOOP_WALKTHROUGH_TIMEOUT_MS` | 10 min | 600000 (apps/runner/src/lib/config.ts:122) | docs/runner.md:1492 |
| `BOOP_STEP_CAP` | 25 | 25 (apps/runner/src/lib/config.ts:70) | docs/runner.md:1493 |
| `BOOP_MAX_OUTPUT_TOKENS` | 100k | 100000 (apps/runner/src/lib/config.ts:257) | docs/runner.md:1494 |
| `BOOP_CACHE_CAP_MB` | 256 | 256 (apps/runner/src/lib/cache-prep.ts:43) | docs/runner.md:1497 |
| `BOOP_SELECT_MAX_LINES` | 1500 | null (apps/runner/src/lib/freeze.ts:223) | docs/runner.md:1507 |
| `BOOP_CHUNK_TIME_BUDGET_MS` | 1200000 | null (apps/runner/src/lib/freeze.ts:197) | docs/runner.md:1508 |
| `BOOP_CHUNK_MAX_FILES` | 20 | 20 (apps/runner/src/lib/chunking.ts:78) | docs/runner.md:1510 |
| `BOOP_BENCH_WALL_CLOCK_MS` | 25 minutes | no visible default | docs/runner.md:4175 |
| `BOOP_STE_MAX_ITERATIONS` | 5 | 3 (apps/runner/src/lib/config.ts:174) | docs/workflow-engine.md:72 |
