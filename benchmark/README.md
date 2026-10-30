# Benchmark

Measuring Boop's review quality against public review benchmarks
(BOOP-402). The first standard is [ReviewBench](https://github.com/review-bench/ReviewBench);
the adapter, the serializer and the local loop this directory's
runbook describes were landed by BOOP-384. The same adapter also runs
under ReviewBench's official Harbor runtime (`harbor/`, BOOP-461) —
the frozen dataset, the separate verifier and the enforced network
isolation come from the runtime, not from a Boop pipeline change.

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
review pipeline and serializes the narrator's inline comments into
that file instead of posting them to GitHub.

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

## The local loop

```sh
cd apps/runner
bun run bench                        # the 25-PR test set
bun run bench --set full             # all 219 pull requests
bun run bench --pr 3                 # one 0-based entry
bun run bench --out ~/runs/a --model vendor/model
```

Requires `OPENROUTER_API_KEY` and `git`. Per pull request the loop
fetches base and head into a shared per-repo store (from the
`review-bench` mirror, falling back to the upstream repository the
way the benchmark's `scripts/try-agent.sh` does), checks the head out
as a worktree, runs the adapter in-process, and writes
`<nwo>_<pr>-<head8>.json` — the harness's own file naming — into the
findings directory. Each written file is re-validated against the
contract and the corpus entry's identity; the loop exits non-zero
when any pull request failed, because the judge scores only what
landed.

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

## The two judge series

There are two, and they are never comparable:

- **Sonnet 5** — the local loop's judge above, and the leaderboard's
  documented judge (the ReviewBench checkout's `npm run judge`).
- **Opus 5** — the Harbor loop's judge, frozen into every published
  task package (`task.toml`: `judge_model = "claude-opus-5"`) and
  enforced by the runtime's own `reviewbench-check-job` gate.

Same pull requests, different judge, different numbers. Every
recorded score names its judge: the local loop's records carry the
judge invocation, the Harbor records carry the task package's judge
fields, and every record in `benchmark/results/` states the judge per
column. A delta between the two series is a judge effect, not a
review effect — the parity record (BOOP-464) measures that split
instead of folding the series together. The ladder and model-matrix
slices each stay inside one series; cross-series comparisons are a
documentation error.

## The Harbor loop

`harbor/` runs the adapter through ReviewBench's official Harbor runtime:
the frozen `review-bench/reviewbench-public@v1` dataset (219 PRs, pinned
base/HEAD commits), the plugin's separate verifier scoring with Claude
Opus 5, and the runtime's own integrity checker (`reviewbench-check-job`).
`harbor/README.md` is the runbook — install (`install.sh`, pinned to
ReviewBench PR #51), the payload build, credential staging, and the
one-PR smoke. `harbor/INTEGRATION.md` records the readiness verdict
(the dataset's allowlist covers `openrouter.ai`, the sandbox is x86-64
only, and the frozen task layout matches the adapter's RB_* surface).

This loop needs no bench image: the sandbox-side runtime travels in as a
payload tarball (`harbor/build-payload.sh`), pinned to the same node/rtk
versions as the production image. Run records land under
`benchmark/results/` (BOOP-460); the judge is the plugin's Opus 5, the
second of the two judge series above.

## The container image

`apps/runner/scripts/build-bench-image.sh` builds the `bench` Docker
target (`docker buildx build --platform linux/amd64 --target bench`),
staging the skill catalog (which lives under `apps/k8s/`, outside the
build context) into the context for the COPY. The image is the
production runtime plus the catalog and the adapter as its entry
point; the four amd64 toolchain pins are ARG defaults in the
Dockerfile.

**The image is not buildable yet.** The contract's platform is
amd64 and every builder this repo runs is arm64 — bun's x86_64
binary SIGILLs under QEMU emulation. The build host is BOOP-410;
until it exists, measure with the local loop or the Harbor loop,
neither of which needs the image (the Harbor payload ships prebuilt
amd64 binaries instead of building on arm64).

## Later slices

The result envelope (`boop-benchmark/v1`), the coverage and leakage
gates, the scheduled run, and the second standard extend this
runbook — see the BOOP-402 slices. The Harbor loop's run ladder
(BOOP-460) is what first writes run records into `benchmark/results/`.
