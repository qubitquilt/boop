# The Harbor bench loop (BOOP-461)

This directory runs Boop's bench adapter through the official ReviewBench
Harbor runtime — the frozen dataset `review-bench/reviewbench-public@v1`,
the plugin's separate verifier, the Opus-5 judge, and the runtime's own
integrity checker (`reviewbench-check-job`). The adapter
(`apps/runner/src/bench-adapter.ts`) is consumed unchanged; no diff under
`apps/runner/**` is expected in this work. Readiness (allowlist, kernel,
architecture, frozen paths) is recorded in `INTEGRATION.md`.

The local loop (`benchmark/README.md`, `apps/runner/scripts/bench-local.ts`)
remains the fast path and the comparison point; this loop exists because the
frozen dataset's verifier and network isolation are what the official
runtime enforces.

## Layout

| Path                   | What it is                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `install.sh`           | installs the runtime (uv tool, pinned ReviewBench PR-51 ref) and prints the resolved SHAs                                                              |
| `INTEGRATION.md`       | the BOOP-462 readiness note: allowlist verdict, kernel check, x86-64 handling, frozen-path mapping                                                     |
| `build-payload.sh`     | builds `payload/payload.tar.gz`: the pinned node 26 x86_64 binary, rtk, libatomic, the compiled adapter, the production dep tree and the skill catalog |
| `sandbox-provision.sh` | the sandbox-side setup the agent execs after extracting the payload (rtk trust, version report)                                                        |
| `boop_agent.py`        | the Harbor agent (`benchmark.harbor.boop_agent:BoopReviewAgent`) that uploads the payload and runs the adapter unchanged                               |
| `test_boop_agent.py`   | wiring tests that pin the agent's exec sequence and env overlay without a Docker daemon (run with the runtime's Python)                                |
| `payload/`             | build artifacts — gitignored, rebuilt on demand                                                                                                        |
| `results/`             | run records — committed (BOOP-460/464)                                                                                                                 |

## Install

```sh
benchmark/harbor/install.sh
```

Requires `uv`. The runtime is pinned to ReviewBench PR #51's ref; the script
prints the resolved harbor version, `reviewbench-harbor` version, and the PR
head commit — record those with every run's evidence.

## Build the payload

The sandbox cannot download anything outside the dataset's frozen allowlist,
so the adapter's runtime travels in as one tarball:

```sh
benchmark/harbor/build-payload.sh          # or --force to rebuild
```

Pins are parsed from `apps/runner/Dockerfile`'s ARGs (node version/SHA, rtk
version/SHA), so a runtime bump in the image cannot drift from the payload.
The build works on any host with bun; running the payload needs the x86-64
sandbox (BOOP-410). The manifest records the SHA and the deliberate fidelity
gaps (codegraph and the BOOP-9 toolchains are not in the payload — the
review pipeline degrades gracefully without them; the structural lens is
skipped and missing interpreters fail individual tool calls, not the review).

## Credentials

Two keys, never mixed:

| Key                   | Where it lives                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENROUTER_API_KEY`  | the reviewer's credential. Exported in the harbor shell (or via `--ae`); the agent passes it to the adapter exec only, and the adapter stages it to a 0400 file and scrubs it from the pipeline env. Never ambient in the sandbox.        |
| `RB_HARBOR_JUDGE_KEY` | the judge's Anthropic key. Read by the plugin and mapped into the separate verifier as `ANTHROPIC_API_KEY`. The reviewer sandbox is guarded against it — `_assert_isolation` fails the trial if either judge-side variable appears there. |

## Smoke run (one PR)

```sh
export OPENROUTER_API_KEY=...
export RB_HARBOR_JUDGE_KEY=...

mkdir -p ~/reviewbench-harbor && cd ~/reviewbench-harbor   # or any scratch dir

harbor run \
  -d review-bench/reviewbench-public@v1 \
  -a benchmark.harbor.boop_agent:BoopReviewAgent \
  -e docker \
  --plugin reviewbench_harbor.reviewbench_plugin:ReviewBenchPlugin \
  --ak runner_dir=/path/to/this/repo \
  -m <openrouter model slug> \
  -n 1 -l 1 -k 1 \
  --job-name <smoke-name> \
  --yes

reviewbench-check-job "jobs/<smoke-name>" "jobs/<smoke-name>/reviewbench-metric.py" --output <smoke-name>-metrics.json
```

`runner_dir` (or the `BOOP_HARBOR_RUNNER_DIR` env) points the agent at a Boop
checkout with a built payload; without it the agent uses the checkout it was
imported from. `-m` passes the OpenRouter slug straight through as
`RB_CONFIG_MODEL` — Harbor also records the model in the trial metadata.

The checker, not the exit code, is the gate: its output reports
`complete`, `scored_trials`, `source_prs` and any exceptions. A smoke run
must show `complete=1` and `scored_trials=1` with no exceptions. Without an
amd64 Docker host you can still verify the wiring: `test_boop_agent.py` pins
the agent's exec sequence against a stub environment, and
`reviewbench-check-dataset <dataset-dir> --hub-ref
review-bench/reviewbench-public@v1` gates the corpus copy itself.

## The model matrix and the ladder

BOOP-459 varies the model across the same frozen corpus by passing the
OpenRouter slug to `harbor run -m` — the wrapper maps it to
`RB_CONFIG_MODEL` byte for byte, a behavior pinned by
`test_boop_agent.py` (`test_model_matrix_slug_passthrough`), and Harbor
records the model in the trial metadata. Scope: at least two models on
the 25–50 PR subset first (`-l 50` covers it); full corpus only for a
model the maintainer promotes. Round repeats (`-k`) come from the
plugin's mean/σ reporting. BOOP-460 runs the ladder (`-l 50 -n 10`,
then the full corpus `-k 1 -n 10`) on amd64 compute, checker-gated
(`complete=1`, `scored_trials` = expected PRs × attempts), archived
under `results/`.

Both slices run inside the Harbor judge series (Claude Opus 5) — see
`benchmark/README.md`'s "The two judge series"; the local loop's Sonnet
5 series is never compared against these numbers.

## Baseline agents (BOOP-463)

Any Harbor-compatible agent runs the same frozen tasks under the same
network policy and the same plugin verifier — that is the competitive
half of this epic, and the numbers land beside Boop's own under
`results/` (and later in `docs/competitive-landscape.md`'s G6 row).

One constraint the frozen task imposes, recorded here before any
baseline spends: the frozen task's allowlist covers model-provider
hosts (`openrouter.ai`, `api.anthropic.com`, …) but **not** package
registries or CLI download hosts. Harbor's pre-integrated agents
install their CLI _inside_ the sandbox during agent setup
(`harbor.agents.installed.*` — e.g. Claude Code curls
`downloads.claude.ai` or `npm install`s from the registry), so a
baseline run must either:

- pass `--allow-agent-host <install host>` — the runtime's own
  mechanism; it extends the agent phase's allowlist only, leaving the
  verifier's frozen `api.anthropic.com`-only policy intact — or
- provision the CLI host-side into the payload, the way
  `build-payload.sh` does for Boop's own runtime.

Record the choice and the extra hosts with the run's evidence: the
allowlist is part of what "same rules" means, and a baseline that
silently needed a wider policy is not a like-for-like comparison.
Each baseline also declares its credential split the way Boop's does
— the reviewer sees only its own key; the judge key stays with the
verifier.
