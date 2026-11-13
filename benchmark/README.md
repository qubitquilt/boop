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
