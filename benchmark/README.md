# Benchmark

Measuring Boop's review quality against public review benchmarks
(BOOP-402). The first standard is [ReviewBench](https://github.com/review-bench/ReviewBench);
the adapter, the serializer and the local loop this directory's
runbook describes were landed by BOOP-384.

This directory sits at the repo root on purpose: `build-runner.yaml`
triggers on `apps/runner/**`, so results under the runner would
rebuild and re-push the runner image every night for a number that
did not change it, and `apps/runner` is the runner image's build
context, which results would grow. No directory under `apps/runner/`
holds documentation outside the runner's build and test gates.

## The agent contract, in one paragraph

ReviewBench runs a reviewer container once per pull request on
`linux/amd64`: the repository checked out at the head commit is
mounted at `/work/repo`, the PR's metadata (`pr.json`, `diff.patch`)
at `/work/pr`, and the container must write one findings JSON file to
`$RB_OUT` and exit. The findings shape — a file, a line range, a
message — is what Boop's narrator already produces, so no pipeline
change was needed: `apps/runner/src/bench-adapter.ts` runs the same
review pipeline and serializes the review's findings into that file
instead of posting them to GitHub. Which findings reach the file is
the [emission profile's](#the-emission-profile-boop-465) decision:
the inline comments always do, and the kept-finding pool joins them
under the default `full` profile.

## What is serialized

`src/bench-findings.ts` maps the narrator's inline comments onto the
contract (its `docs/JUDGING_INPUT.md` is the strict statement):

| Inline comment (the narrator's output) | Findings row                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| `path`                                 | `file` — repository-relative, forward slashes, no leading `./`                       |
| `line`                                 | `start_line` — the resolved post-diff line, exact at `pr.head`                       |
| `endLine`                              | `end_line` — the snippet window's last line; same as start for a single-line finding |
| `body`                                 | `message` — what is wrong and why                                                    |

The `pr` block (`repo`, `pr_number`, `base`, `head`) comes from the
contract's `pr.json`, cross-checked against the `RB_*` env — head,
PR number, base, and the repository itself (`repo` and `nwo` must
name the same owner/repository as `RB_NWO`) — and any mismatch fails
the pull request, as the contract requires. The URL is canonicalized
to `https://github.com/<owner>/<repo>` before it enters the file, so
a tolerated intake shape can never fail output validation after the
review has run. `agent` and `producer` are `RB_AGENT`.
`usage.time_in_ms` is the adapter's wall clock.

The OpenRouter credential is staged to a 0400 file and both accepted
env names (`RB_CONFIG_OPENROUTER_API_KEY`, `OPENROUTER_API_KEY`) are
removed from the pipeline's environment, so the pipeline sees the key
only through its file seam. Declaring the credential as a **file** in
the portal's manifest is the stronger form: a credential delivered as
an environment variable remains in the process's exec-time
environment for the container's lifetime, which no in-process
scrubbing can retract.

Inlines the anchor resolver could not pin to a line (the BOOP-438
line-0 sentinel) are **not** serialized — the contract needs line
numbers at `pr.head` and the runner never guesses a line. They are
counted in the run's log line. A pull request whose narrator posted
zero inline comments yields an empty `findings` array, which the
contract accepts; the loop logs it when the pipeline kept findings
the narrator folded into prose.

## The emission profile (BOOP-465)

`BOOP_BENCH_EMISSION` selects what a bench run emits:

| Profile                     | Narrator                                                                                             | Findings file                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `full` (default)            | Emit every actionable finding in the table as an inline comment, including low severity — no 3-8 cap | The narrator's inlines **and** the post-kill-filter kept pool, merged |
| `github` (or anything else) | Today's cap: 3-8 of the most important findings                                                      | The narrator's inline comments only                                   |

Unset means `full`: the adapter's only callers are bench runs (this
loop's child processes and the container entrypoint), so both get the
profile without new wiring. A comparison run sets
`BOOP_BENCH_EMISSION=github` explicitly to reproduce the pre-BOOP-465
shape. Product review runs never execute the adapter and never carry
the variable, so the product path — the capped prompt, the same post
shape, BOOP-82's invisible-tail rendering on GitHub — is unchanged.

The merge is deduped on (normalized path, start line) and on the
finding's narrator tag — the severity-relative position the
reconciler's numbering mints (`B1` is the first blocking finding; a
finding's own `id` is internal bookkeeping the narrator never sees,
and never joins), corroborated by the inline anchoring in the
finding's file, so a resolver-corrected inline still covers its
finding across a drifted line while a misassigned tag whose inline
anchored elsewhere never suppresses the row it names. Where an inline
and a kept finding share the anchor, the inline's message wins and
the row counts once. A merged pool row anchors where the expert put
it: the expert's own post-diff `path:line` (the expert reviewed the
checkout at `pr.head`); the adapter verifies it against that checkout
— the path must exist and the line must fall inside the file — and a
row whose anchor fails the probe, or that has none (no path, no
integer line above 0), is counted and never serialized: no guessed
lines, the rule the inline path already ran under. A verified
non-issue (BOOP-360) is never serialized either: the judge scores
defects, and the pipeline itself verified those are not defects.

Every pull request logs one funnel line, the lightweight form of the
BOOP-403 run envelope:

```
[bench] <nwo>#<pr>: 12 finding(s) (funnel raw 15 -> kept 14 -> anchored 12 -> inlined 8 -> serialized 12), ...
```

The pool-side counts are measured under every profile, so a
comparison run's funnel shows exactly what the inline-only shape
dropped.

This profile exists to move the 20261102-150555 baseline: 75 emitted
findings against 352 golden (median 3 per PR, 19 of 25 PRs at 3 or
fewer), 88% of them judged valid — recall was capped by emission, not
by matching (that run's `RETRO.md` §4.1-4.2). Whether the profile
clears 2× the baseline's finding count on the same 25-PR set is the
live measurement BOOP-466's A/B takes; the machinery alone does not
prove the number.

## Replay (#1004)

Replay is how a pure-stage change is compared without paying for a new
model run. A recorded attempt (#1003) carries the canonical request and
response digests plus the artifact bodies for every model call, and the
args/output digests plus bodies for every recorded tool call. Replay
serves those bytes back when the request hash matches; a miss, a
missing-byte flag, or a digest mismatch fails the pull request. No live
provider or tool call is made, so a replay that cannot be reproduced is
loud rather than silently re-derived. The Decisions API is not captured
by #1003; an enabled decision attempt is a counted replay miss. Preserve
`BOOP_DECISIONS_ENABLED=0` when the original attempt had decisions
disabled.

```sh
cd apps/runner
bun run bench --replay <recording-root> [--pr 3] [--concurrency 5]
bun run replay:verify                    # the fixed sample
```

`<recording-root>` holds one directory per pull request, named with the
same findings key the loop writes (`<nwo>_<pr>-<head8>`). Each directory
has:

```
model-calls.jsonl    #1003 model-call ledger rows
tool-calls.jsonl     #1003 tool-call ledger rows
artifacts/<filename> the prompt/response/tool bodies the rows name
```

Export the ledgers from the receiver's admin run detail (or
`ListModelCalls` / `ListToolCalls`) and copy the artifact bodies out of
the run's object-storage prefix. The recording is the run's own bytes;
replay never invents a prompt or a response.

The fixed sample and the comparison check live in
[replay/README.md](./replay/README.md). It is a recorded narrate call
and tool invocation in the #1003 shape, not a raw BOOP-384 corpus
stream: the repository holds no captured corpus bytes. What it proves is
the replay contract and the comparison's sensitivity — the same call
returns the recorded text and the same posted digest, and a changed
posted field is reported as a difference.

## The local loop

```sh
cd apps/runner
bun run bench                        # the 25-PR test set
bun run bench --set full             # all 219 pull requests
bun run bench --pr 3                 # one 0-based entry
bun run bench --out ~/runs/a --model vendor/model
bun run bench --concurrency 5        # up to 5 pull requests at once
bun run bench --usage-out ~/runs/a-usage   # the run's cost accounting
```

Requires `OPENROUTER_API_KEY` and `git`. Per pull request the loop
fetches base and head into a shared per-repo store (from the
`review-bench` mirror, falling back to the upstream repository the
way the benchmark's `scripts/try-agent.sh` does), checks the head out
as a worktree, runs the adapter in its own process, and writes
`<nwo>_<pr>-<head8>.json` — the harness's own file naming — into the
findings directory. Each written file is re-validated against the
contract and the corpus entry's identity; the loop exits non-zero
when any pull request failed, because the judge scores only what
landed.

The **model id** is the provider's model id, not a provider-qualified
one: `--model openrouter/free` runs OpenRouter's free router, and
`--model anthropic/claude-sonnet-5` runs one OpenRouter model. The
runner names the provider itself (`openrouter/`), so a
provider-qualified id (`openrouter/openrouter/free`) is sent as a model
id that does not exist and every call fails with "model unavailable".

`--usage-out <dir>` names where the run's **cost accounting** is
written: one file per pull request (`<nwo>_<pr>-<head8>.usage.json`)
holding the model calls the run made, the tokens they spent and the
cost. The default is `<out>-usage`, a sibling of the findings
directory — never a subdirectory of it, because the judge reads every
`.json` under the candidate directory as a candidate file. The token
numbers also ride in the findings file's own `usage` block (the judge
reads those fields), so the judge's `results.json` carries the run's
cost even when no accounting directory was named. The baseline run
(20261102-150555) recorded wall time only, so its cost columns read
"not recorded" — a run that records nothing is not a run that spent
nothing.

`--concurrency <n>` runs up to `n` pull requests at once (default 1).
Each review is its own process — the container path's
one-container-per-pull-request model — so a pull request that trips
the adapter's hard wall-clock bound exits alone instead of taking its
in-flight siblings with it, and no state is shared between concurrent
runs (each pull request stages its OpenRouter key to its own file
beside its `pr.json`). The git phase against a repository's shared
clone is serialized behind a per-repo lock — `git fetch` and
`worktree add` lock the store — while the reviews themselves run
fully parallel. The ceiling is the model provider's rate limit, not
this loop.

Give every run its own `--out` (the default already stamps one per
run): a reused directory can hold stale findings from an earlier set
or configuration, and the judge scores whatever it finds there.

Judging runs in a ReviewBench checkout, not here:

```sh
git clone https://github.com/review-bench/ReviewBench && cd ReviewBench && npm ci
npm run judge -- --candidate <findings dir> --provider <provider> --model <model> \
  --output <results.json> --concurrency 1
```

The judge is slow under concurrent load; a high `--concurrency`
surfaces as "matcher returned invalid JSON response"
(`REVIEW_BENCH_JUDGE_TIMEOUT_MS` raises its per-call budget). The
leaderboard's judge is Claude Sonnet 5 — record the judge provider
and model with every result, since the model changes the scores.

## The comparison run (#1380)

The coverage claim is a claim about a corpus, so it is measured on one:
the 25-pull-request test set, re-run through the plan pipeline and
compared against the recorded baseline in
[`docs/bench-eval-20261102-150555/`](../docs/bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md).
The metrics are the **coverage-miss class** (b), the **matching-miss
class** (c), the **grounded recall**, the **model calls per review** and
the **tokens per review**.

The analysis is not reimplemented. The baseline's own scripts —
`analysis/classify.py`, `analysis/make_tables.py`,
`analysis/fetch_changed_files.py` — do the classification and the
tables, and `analysis/evidence_guard.py` checks the inputs; a run under
comparison is analyzed by passing **that run's own** `--run-dir`,
`--analysis-dir` and `--fingerprint-file`. The tooling in
[`benchmark/analysis/`](./analysis) drives them:

```sh
# 1. the run (the plan pipeline), into a fresh directory
cd apps/runner
BOOP_BENCH_EMISSION=github bun run bench --set test --concurrency 5 \
  --out "$RUN/findings" --usage-out "$RUN/usage" \
  --model openrouter/free
#    BOOP_BENCH_EMISSION=github pins the baseline's emission profile (see
#    above); unset means "full", which is NOT comparable with the
#    recorded baseline.
#    --model is the provider's model id: "openrouter/free", NOT
#    "openrouter/openrouter/free". The runner prepends the provider
#    itself, so a provider-qualified id is sent as a model that does
#    not exist and every call fails.

# 2. the judge, in a ReviewBench checkout — once per arm, same model
cd "$BOOP"
python3 benchmark/analysis/judge_arm.py \
  --findings-dir "$RUN/findings" --run-dir "$RUN" \
  --reviewbench "$REVIEWBENCH" \
  --provider openrouter --model openrouter/free
#    The same command judges the OLD arm: point --findings-dir at a
#    COPY of docs/bench-eval-20261102-150555/findings/ and --run-dir at
#    the copy's run directory. The baseline's own files are read only.
#    OPENROUTER_API_KEY must be in the environment; the script passes
#    the caller's environment through, so the key never appears in an
#    argv, a log line or a file.
#    --provider/--model name the judge's model the way --model does for
#    the reviewer. A model the bundled registry does not know needs the
#    models.json overlay the baseline used
#    (docs/bench-eval-20261102-150555/judge-config/models.json): set
#    PI_CODING_AGENT_DIR to a directory holding that file. The overlay
#    names the key by ENV VAR, never by value.
#    The judge scores one pull request per model call and a model that
#    answers with a malformed response fails that pull request and no
#    other. The script re-runs the judge for the failures it left
#    behind (the judge's own checkpoint keeps the pull requests it
#    scored) and stops when a re-run scores no new pull request. Pass
#    --no-strict to let the judge write the pull requests it scored even
#    if one pull request errored; the comparison then runs over the
#    pull requests both arms share, and the report names the ones that
#    are missing.

# 3. the instrument validation, the plan coverage, and the comparison
cd "$BOOP"
python3 benchmark/analysis/validate_judge.py \
  --rerun-dir "$OLD_ARM" --out "$RUN/instrument-validation.md" \
  --json-out "$RUN/instrument-validation.json"
python3 benchmark/analysis/plan_coverage.py \
  --run-log "$RUN/run.log" --findings-dir "$RUN/findings" \
  --out "$RUN/plan-coverage.json" --markdown "$RUN/plan-coverage.md"
python3 benchmark/analysis/run_usage.py \
  --run-log "$RUN/run.log" --findings-dir "$RUN/findings" \
  --out "$RUN/run-usage.json" --markdown "$RUN/run-usage.md"
python3 benchmark/analysis/run_report.py \
  --run-dir "$RUN" --run-log "$RUN/run.log" \
  --judge-model "$JUDGE_MODEL" --emission-profile github --concurrency 5 \
  --corpus-commit "$CORPUS_COMMIT" --out "$RUN/preamble.md"
python3 benchmark/analysis/compare_runs.py \
  --run-dir "$RUN" \
  --golden-dir "$REVIEWBENCH/golden" --corpus-dir "$REVIEWBENCH/corpus" \
  --scratch /tmp/boop-bench-scratch \
  --baseline-rerun-dir "$OLD_ARM" \
  --validation "$RUN/instrument-validation.json" \
  --plan-coverage "$RUN/plan-coverage.json" \
  --run-usage "$RUN/run-usage.json" \
  --reviewer-model "$REVIEWER_MODEL" \
  --preamble "$RUN/preamble.md" \
  --out "$RUN/comparison.md" --json-out "$RUN/comparison.json"

# 4. publish the run's artifacts beside the recorded baseline
python3 benchmark/analysis/publish_run.py \
  --run-dir "$RUN" --destination "docs/bench-eval-$STAMP" \
  --old-arm-dir "$OLD_ARM" \
  --reviewer-model "$REVIEWER_MODEL" --judge-model "$JUDGE_MODEL" \
  --emission-profile github --concurrency 5 --corpus-commit "$CORPUS_COMMIT" \
  --run-log "$RUN/run.log"
```

**One judge, two arms.** The judge is the measuring instrument: two
arms judged by different models are not a comparison. The recorded
baseline was judged with `openrouter/anthropic/claude-sonnet-5`, so an
A/B against it re-judges the **old arm's own findings files** (the
25 files in `docs/bench-eval-20261102-150555/findings/`) with the same
judge the new arm used, and compares the two under that one judge. The
comparison prints both sets of numbers, labelled: the A/B (old arm vs
new arm, one judge) and the recorded baseline's own numbers (under
Claude Sonnet 5). They are never mixed.

**The instrument is validated before it is trusted.**
`benchmark/analysis/validate_judge.py` is the step that decides whether
the A/B means anything: the old arm, re-judged with this comparison's
judge, must reproduce the recorded baseline's classification for the
metrics the epic claims — the a/b/c/d miss classes and the grounded
recall, per pull request. It reports the agreement rate per metric and
names every pull request that disagrees. If the instrument does not
reproduce the baseline, the comparison says so and says what it means.

**The label vocabulary the judge used.** The judge's classifier answers
the prompt's `"tp" | "fp"` question. A judge that answers with a label
outside that vocabulary (the free model answers `"true"`) has every
unmatched candidate mapped to `novel_fp` by the judge's own
post-processing. The a/b/c/d classes and the grounded recall do not read
that label — the classification is driven by `covered_golden_indices` and
by a candidate's status being one of `novel_tp`/`novel_fp`, and class c
treats both novel statuses identically — so they are sound. The
novel_tp / novel_fp **split** is not, and everything derived from it
(`unmatched_fp_count`, `augmented_precision`, `novel_tp_yield`) is
excluded from the headline. `validate_judge.py` reports the split as
recorded and reports whether reading `"true"` as `"tp"` reproduces the
recorded baseline's split, so the exclusion is a measurement and not an
assumption.

**The plan is fail-open, so the arms are per pull request.** A plan that
cannot be built, or one that leaves a changed range unassigned, falls
back to the chunk partition and the skill dispatch: the old shape. A
fallback review is not a plan review, and a comparison that counted one
as the other would measure the panel and call it the plan. The run log
says which is which — the plan stage logs one of two lines per review —
and `benchmark/analysis/plan_coverage.py` turns that into a per-pull-
request table. The comparison prints it.

**The emission profile is pinned.** The recorded baseline ran before
BOOP-465, so its shape is today's `github` profile: the narrator's
3-8 cap and the inline-only file. A comparison against it sets
`BOOP_BENCH_EMISSION=github` explicitly. Unset means `full` (every kept
finding, the pool merged in), which is the pipeline's own default and
**not** comparable with the recorded baseline — under `full` the plan's
extra coverage reaches the judge, under `github` it is bounded by the
narrator's cap. Measure both if the question is what the plan covers
rather than what the old panel covered.

**The cost metrics.** The baseline's run recorded wall time only, so
its token and model-call columns read "not recorded" — with the artifact
and the key that proves it. The wall-clock column is the one cost
number both runs carry, and it is **model-confounded**: the baseline
ran on `openrouter/auto` and this run ran on the free model. The new
run's model-call count and tokens come from the cost accounting the
adapter writes, and `benchmark/analysis/run_usage.py` recomputes them
from the run log's `completion` records, which carry every model call
the run made. The two differ: the accounting sums the lens rows, the
decision rows and five named orchestrator stage rows, and two stages
that make model calls of their own — the adversary-traps pass and the
STE polisher — carry no row in that sum, so the accounting's count is
lower than the run's own. The comparison reports both, each named.

**The artifact layout** a comparison run produces:

```
<run-dir>/
  findings/<nwo>_<pr>-<head8>.json    the emitted findings (judge-scored)
  usage/<nwo>_<pr>-<head8>.usage.json  the run's cost accounting
  scoring/results.json                the judge's output
  scoring/results.details.json        the judge's per-finding detail
  analysis/changed_files.json         the changed-file sets (git)
  analysis/run-fingerprint.json       the run's own integrity fingerprint
  analysis/coverage-map.json          the baseline's classify.py output
  analysis/miss-classification.json   the baseline's classify.py output
  analysis/tables.md                  the baseline's make_tables.py output
  plan-coverage.json / .md            the plan-or-fallback verdict per PR
  run-usage.json / .md                the run's own cost, from the log
  instrument-validation.json / .md    the judge's agreement with the baseline
  comparison.md                       the comparison
```

**The arms' pull-request sets decide what is comparable.** The
comparison prints the metric table over the pull requests the arms
share, and says so when the sets differ; a corpus-wide total over
different pull-request sets is not a comparison, so none is printed.

**The baseline's own analysis still reproduces.**
`benchmark/analysis/verify_baseline_reproduction.py` proves it:
`classify.py` rewrites `miss-classification.json` and
`coverage-map.json` byte for byte (sha256), and `make_tables.py`
renders the tables the committed `GOLDEN-MISS-ANALYSIS.md` carries, cell
for cell. The reproduction runs in a temporary directory; the baseline's
own files are read only.

```sh
python3 benchmark/analysis/verify_baseline_reproduction.py \
  --golden-dir "$REVIEWBENCH/golden"
python3 benchmark/analysis/test_compare_runs.py      # the tooling's own tests
python3 benchmark/analysis/test_judge_validation.py  # the validation's own tests
```

### What the run found (20261204-004402)

The comparison is committed beside the recorded baseline, in
[`docs/bench-eval-20261204-004402/`](../docs/bench-eval-20261204-004402/);
`comparison.md` is the document. The short version:

- **The judge is a valid instrument for the metric the exit criterion
  names.** The old arm, re-judged with the same judge the new arm used,
  reproduced the recorded baseline's **coverage-miss class on all 25
  pull requests**. It did not reproduce the matching-miss class on 6 of
  them (19/25) or the grounded recall on 8 of them (17/25), so the
  coverage verdict is the strong half of the comparison and the recall
  comparison is the weak half.
- **The coverage-miss class GREW: 144 to 177.** The grounded recall fell
  from 0.148 to 0.105. The comparison names what the plan dropped: 45
  golden entries the old arm covered and the new arm did not, by pull
  request, file and line, and the 30 it gained.
- **The plan ran on 4 of the 25 pull requests.** The other 21 fell back
  to the chunk partition and the skill dispatch — the old shape — because
  the survey named no contract card, or because the partition left a
  changed range unassigned and the plan was rejected. Those pull
  requests are counted as fallbacks, never as plan runs.
- **The growth is the plan's, not the reviewer's model's.** The
  fallback pull requests ran the OLD shape on the new arm's model, and
  their coverage-miss rate barely moved (0.406 → 0.423); the plan pull
  requests' rate went 0.424 → 0.898. The decomposition is in
  `comparison.md`'s "Where the regression comes from".
- **The cost claim holds, in the epic's own unit.** The plan pull
  requests and the fallback pull requests ran in the SAME run on the
  SAME model, so the two shapes' costs are directly comparable: the old
  shape (the fallback group) made **17.3 model invocations per review**
  against the new shape's **6.5** — the measured counterparts of the
  epic's code-derived "about nineteen" and its "six plus the packet
  count" — and 2,168,538 tokens per review against 714,116. The tokens
  ride the agent loops' steps, so a model that loops longer spends
  more; the invocation count is the unit the epic's claim is in.
- **The cost numbers against the recorded baseline.** The new arm's
  model calls and tokens per review are the first run's cost numbers
  that exist; the recorded baseline carried wall time only, so its
  token and model-call columns read "not recorded", and the wall-clock
  comparison is model-confounded. The "about nineteen model calls"
  figure the epic quotes is code-derived, not recorded.
- **The free model cannot run this corpus.** The free model's
  account-wide daily cap is 1000 requests and this corpus costs about
  4,300, so the run used a cheap paid model. The model is named in the
  comparison's preamble and in the published directory's README.

### What the run found (20261225-200354, #1395 re-measure)

The post-fix re-run is committed in
[`docs/bench-eval-20261225-200354/`](../docs/bench-eval-20261225-200354/);
`summary.md` there carries the short version and `comparison.md` the
numbers. Same corpus commit, reviewer model, judge model, emission
profile and concurrency as the 20261204 run.

- **The fallback rate fell from 21 of 25 (84%) to 11 of 25 (44%).** The
  plan ran on 14 pull requests (was 4). Zero pull requests now fall back
  because a changed range has no owning contract card — the #1395
  defect. The 11 remaining fallbacks are 7 surveys that named no contract
  card and 4 contracts that resolved no concern bundle, the
  other-reason fallbacks the plan is supposed to keep.
- **The coverage-miss class grew again: 144 to 246 (+102),** under a
  judge that reproduced the baseline's class on 25 of 25 pull requests.
  The plan group accounts for +93 of the growth (rate 0.405 -> 0.827);
  the fallback group, the old shape on the new model, grew +9. Grounded
  recall fell to 0.051 (recorded baseline 0.145). The epic #1368
  criterion that the class does not grow is not met; closing #1395 on
  its measured fallback rate does not close that question.
- **The cost claim holds.** In this one run on one model, the plan shape
  made 7.6 model invocations per review against the fallback shape's
  16.2. The fix put more pull requests on the cheaper shape; the cheaper
  shape covers less.

## The container image

`apps/runner/scripts/build-bench-image.sh` builds the `bench` Docker
target (`docker buildx build --platform linux/amd64 --target bench`),
staging the skill catalog (which lives under `apps/k8s/`, outside the
build context) into the context for the COPY. The image is the
production runtime plus the catalog and the adapter as its entry
point; the four amd64 toolchain pins are ARG defaults in the
Dockerfile.

BOOP-460 builds this image on the dedicated native x86-64
`boop-bench-amd64` runner, without QEMU emulation. The
`build-runner-bench` workflow publishes on trusted main-branch and
manual runs and records the immutable registry digest. Its smoke
invocation confirms the image starts and rejects missing benchmark
inputs before any model requests. The Harbor job remains separate and
is gated by its checker and approved model credentials.

## Later slices

The result envelope (`boop-benchmark/v1`), the coverage and leakage
gates, the scheduled run, and the second standard extend this
runbook — see the BOOP-402 slices. Nothing here yet writes into
`benchmark/results/`.

## Native AMD64 image build (BOOP-460)

The `build-runner-bench` workflow runs only on `boop-bench-amd64`, a
single ephemeral ARC runner pinned to node 7. Its Docker-in-Docker daemon
uses a pod-local Unix socket and ephemeral storage; it does not install a
second Docker runtime on the K3s host or expose a Docker TCP endpoint. The
scale set tolerates only node 7's onboarding taint. This workflow has no
`pull_request` trigger, because its runner sidecar is privileged.

On a push to `main`, or a manual dispatch against `main`, the workflow
builds the native `linux/amd64` bench target, pushes a commit-tagged image
to GHCR, records the returned immutable digest, and starts that digest with
no benchmark inputs. The smoke must fail with the adapter's `missing
RB_HEAD` contract error, not an architecture or runtime error. It makes no
review or judge requests. Review the digest in the workflow summary before
using it in the Harbor agent configuration.

The `build-runner-bench` job is an image-build path, not the benchmark
ladder. A model run still requires the BOOP-461 Harbor adapter, the
BOOP-462 kernel check, separate reviewer and judge credentials, and a
checker-gated budgeted smoke run before the 50-PR or 219-PR ladder.
