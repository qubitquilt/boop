# #1395 re-measure: fallback rate after the unowned-range fix

Date: 2026-12-25. Run stamp: `bench-eval-20261225-200354`. Code under test:
`7ac7863a85bec10bd7494f6c497ae8dc5d918702` (contains the #1395 fix from
PR #1427, `9ba8ccbe`). Corpus commit:
`228f2a8d662c9c1c12d25757e23c52c9a6170d5a` (the same corpus commit as the
pre-fix run). Full artifacts are in this directory; the comparison against
the recorded baseline is in `comparison.md`. Numbers below are quoted from
those artifacts.

## Harness

The prior runs' recipe (`benchmark/README.md`, "The comparison run
(#1380)"), unchanged:

```sh
cd apps/runner
BOOP_BENCH_EMISSION=github bun run bench --set test --concurrency 5 \
  --out "$RUN/findings" --usage-out "$RUN/usage" \
  --model qwen/qwen3-coder-30b-a3b-instruct
python3 benchmark/analysis/judge_arm.py \
  --findings-dir "$RUN/findings" --run-dir "$RUN" \
  --reviewbench "$REVIEWBENCH" \
  --provider openrouter --model qwen/qwen3-coder-30b-a3b-instruct
# the same judge command over the old arm's findings
# (docs/bench-eval-20261102-150555/findings/, copied, never written)
python3 benchmark/analysis/plan_coverage.py --run-log "$RUN/run.log" \
  --findings-dir "$RUN/findings" \
  --out "$RUN/plan-coverage.json" --markdown "$RUN/plan-coverage.md"
python3 benchmark/analysis/run_usage.py --run-log "$RUN/run.log" \
  --findings-dir "$RUN/findings" \
  --out "$RUN/run-usage.json" --markdown "$RUN/run-usage.md"
python3 benchmark/analysis/compare_runs.py --run-dir "$RUN" \
  --golden-dir "$REVIEWBENCH/golden" --corpus-dir "$REVIEWBENCH/corpus" \
  --baseline-rerun-dir "$OLD_ARM" --validation "$RUN/instrument-validation.json" \
  --plan-coverage "$RUN/plan-coverage.json" --run-usage "$RUN/run-usage.json" \
  --reviewer-model qwen/qwen3-coder-30b-a3b-instruct \
  --preamble "$RUN/preamble.md" \
  --out "$RUN/comparison.md" --json-out "$RUN/comparison.json"
```

Reviewer and judge model: `qwen/qwen3-coder-30b-a3b-instruct` (the pre-fix
run's cheap paid model; the free model's daily cap is 1000 requests).
Emission profile `github`, concurrency 5 — the same settings as the
pre-fix run (`docs/bench-eval-20261204-004402/`). Bench exit 0: 25 of 25
pull requests finished, 0 failed, harness wall clock 1765s. The bench's
own cost accounting (`usage/`) totals 2096 model calls, 35,584,184 tokens
and $5.3656; the run log's completion records total 2574 steps and
44,878,311 tokens (`run-usage.md`). Judge spend is not recorded in the
artifacts.

## Fallback rate: the #1395 exit criterion

| Run                                           | Ran the plan | Fell back | Fallback rate |
| --------------------------------------------- | -----------: | --------: | ------------: |
| Pre-fix (`bench-eval-20261204-004402`, #1380) |      4 of 25 |  21 of 25 |           84% |
| Post-fix (this run)                           |     14 of 25 |  11 of 25 |           44% |

Pre-fix fallback reasons: 13 pull requests left changed ranges unassigned
because no contract card owned them (the #1395 defect), 8 named no
contract card. Post-fix: **0** fall back for the unowned-range reason.
The 11 remaining fallbacks are 7 where the survey named no contract card
and 4 where a contract resolved no concern bundle (figlet-comment-generator
#32: 18 ranges; agents-config #1: 51; LANdalf #88: 2; ForgeMap #106: 1) —
the other-reason fallbacks the ticket says must still fall back. The
per-pull-request table is `plan-coverage.md`.

**The corpus's fallback rate after the change is 11 of 25 (44%), down
from 21 of 25 (84%) before it.** That is the number #1395's exit criterion
asks to have measured again and written down.

## Coverage-miss class against the GOLDEN baseline (epic #1368)

One judge judged both arms. The judge reproduced the recorded baseline's
coverage-miss class on 25 of 25 pull requests
(`instrument-validation.md`), so the class comparison is controlled.

| Metric                    | Recorded baseline | Old arm, re-judged | New arm (post-fix) |  Delta |
| ------------------------- | ----------------: | -----------------: | -----------------: | -----: |
| Coverage misses (class b) |               144 |                144 |                246 |   +102 |
| Matching misses (class c) |                58 |                 51 |                 64 |    +13 |
| Grounded recall (micro)   |             0.145 |              0.162 |              0.051 | -0.111 |

**The coverage-miss class GREW: 144 → 246 (+102).** The epic #1368 exit
criterion "the class does not grow" is not met by this run. Where the
growth comes from (`comparison.md`, "Where the regression comes from"):
the 14 plan pull requests grew +93 (89 → 182; rate 0.405 → 0.827 over
their 220 golden TPs); the 11 fallback pull requests — the old shape on
the new model — grew +9 (55 → 64; rate 0.417 → 0.485). The plan's share
is the larger one; the split is a decomposition over different pull
requests, not a controlled experiment. For scale: the pre-fix run
measured 177 coverage misses with the plan on only 4 pull requests; this
run measures 246 with the plan on 14.

The cost claim still holds in the epic's unit: in this one run on one
model, the plan shape made 7.6 model invocations per review against the
fallback shape's 16.2, and 887,810 tokens per review against 2,949,906
(`comparison.md`, "The two shapes, on one model"). The fix moved more
pull requests onto the cheaper shape; the cheaper shape covers less.

## Not covered

- No runner code changed in this run; the re-run surfaced no defect in
  the #1395 fallback routing itself. The coverage-miss growth is the
  plan-vs-panel question the epic owns, recorded here, not fixed here.
- Judge spend and the judge's own wall clock are not in the artifacts;
  judge wall time is visible only in the run timestamps (both arms judged
  between 20:33 and 21:20 PST at judge concurrency 1).
- One run, one sample: the survey is an LLM call, so which pull requests
  name no contract card varies between runs (7 this run, 8 pre-fix, with
  different pull requests). The fallback rate is this run's measurement,
  quoted as such.
