# boop-runner

The half of BoopPr that does the work. One-shot runner that reviews a
PR. Invoked as a Kubernetes Job by the boop-receiver when a
`pull_request` or `issue_comment` event with `@BoopPr` arrives.

## What it does

1. Reads the GitHub installation token the receiver minted for this
   run — a narrowed, repository-scoped token mounted as a 0400 file
   (`/secrets/github-token`). The runner holds no App credential.
2. Clones the PR at `PR_HEAD_SHA` into `/work/repo`.
3. Reads the boop skill (`SKILL.md` + the seven lens files + the
   persona resource) from the ConfigMap mount. Reads are plain `fs.readFile`.
4. Runs the multi-expert pipeline:
   - **walkthrough** — one LLM call generates a human-readable
     PR summary that every expert consumes as shared context.
   - **classify** — one LLM call tags the PR type so dispatch
     can pick the right experts.
   - **N experts in a bounded pool** — one LLM call per active
     lens, with the lens file as system prompt and walkthrough +
     diff as user message. At most `BOOP_EXPERT_CONCURRENCY`
     experts are in flight at once (default 3; 1 is the
     sequential run).
   - **gather** — de-duplicates the findings in-process.
   - **meta-review** — one LLM call that may request a bounded
     re-pass of experts whose findings "stick out as
     potentially wrong" (one re-pass per run, no loops).
- **narrate** — one final LLM call that synthesizes the
      walkthrough and the (re-reviewed) findings into the
      structured `=== SUMMARY === / === INLINE COMMENTS ===
      / === END ===` block.
    - **ste-lint-mechanical** — runs `lib/ste-lint.ts`
      deterministically against the narrator's draft and
      records the drift count for the polisher + dashboard.
      No LLM call.
    - **ste-lint-polisher** — adaptive loop that drives a
      dedicated STE polisher agent
      (`skills/boop/agents/ste-polisher.md`) until the drift
      count drops to the threshold (default 0), the loop
      plateaus, two consecutive iterations fail, or the
      iteration budget is exhausted. Every stop path returns
      the best draft seen — a partially polished review ships,
      the loop never fails the run.
      Two default-off decisions guard the rewrite: a
      per-iteration span check
      (`BOOP_DECISION_STE_POLISH_ACCEPT`) and a final
      whole-draft gate (`BOOP_DECISION_STE_MEANING`).
      Skipped when `BOOP_STE_LINT_ENABLED=0`.
    - **learnings** — reads the repository's rolling markdown
      knowledge document and injects only its heading TOC with
      line ranges. The body is never inlined, so the context
      cost stays flat as the document grows.
      Skipped when the `learnings` feature flag is off.
    - **reflection** — one end-of-run turn that edits that
      document in place through a two-tool, path-pinned surface.
      The runner compares the bytes and writes back only when
      something actually changed.
 6. Posts the summary as a single PR comment and the inline
    comments as line-pinned review comments.

Every run — including a comment-triggered `@BoopPr review` — gets the
same status comment with a progress checklist. The receiver's 👀 on
the trigger comment is the only reaction; there is no terminal
reaction on the trigger.

## Bench mode (ReviewBench, BOOP-384)

`src/bench-adapter.ts` is a sink for the
[ReviewBench](https://github.com/review-bench/ReviewBench) agent
contract: it runs the same review pipeline and serializes the
review's findings into the benchmark's findings file (a file, a line
range, a message) instead of posting to GitHub. The
[emission profile](../../benchmark/README.md#the-emission-profile-boop-465)
(`BOOP_BENCH_EMISSION`, default `full`) decides what reaches the
file: the narrator drops its 3-8 inline cap and the post-kill-filter
kept pool merges with the inlines; `github` reproduces the
inline-only shape. Product reviews never execute the adapter and
keep the cap. The contract's container surface (`RB_NWO`, `RB_BASE`,
`RB_HEAD`, `RB_OUT`, `pr.json`, …) maps onto the runner's own env; GitHub reads
are absent by construction and every post lands on a no-op client.
The `bench` Docker target is that adapter as an amd64 entry point
with the skill catalog baked in; `bun run bench`
(`scripts/bench-local.ts`) runs the adapter as one subprocess per
pull request — the contract's one-container-per-PR model — against
locally cached clones, with `--concurrency <n>` for parallel runs
(git against a repository's shared clone is serialized behind a
per-repo lock).

The runbook — the local loop, the image build, and judging — lives in
[../../benchmark/README.md](../../benchmark/README.md); the contract
mapping is in [../../docs/runner.md](../../docs/runner.md). BOOP-460
builds the amd64 image on a dedicated native x86-64 runner; no QEMU
emulation is used.

### Replay (BOOP-384 comparisons, #1004)

`bun run bench --replay <dir>` runs the same loop against a recording
instead of a provider. `<dir>` holds one recording per findings key
(`<nwo>_<pr>-<head8>/`), each with `model-calls.jsonl`,
`tool-calls.jsonl`, and the artifact bodies those rows name. Model
requests are matched by canonical request hash and tool inputs by
`args_sha256`; a miss, a missing-byte flag, or a digest mismatch throws
`ReplayMissError` and fails that pull request. No live model, decision,
or tool call is made, and `OPENROUTER_API_KEY` is not read. The
Decisions API is not recorded by #1003, so an enabled decision attempt
is a replay miss; carry the original `BOOP_DECISIONS_ENABLED=0` setting
when the recorded attempt had decisions disabled.

`bun run replay:verify [sample-dir]` replays the fixed sample under
`benchmark/replay/pure-stage-sample` and compares the posted output byte
for byte. The sample, its evidence, and the recording shape are in
[benchmark/replay/README.md](../../benchmark/replay/README.md). Replay
is a benchmark/dev surface only: no Job mode, runner env flag, or
product default was added.

## Unified `boop` CLI

`boop` is the unified standalone CLI built from `apps/runner/src/cli/`.
It runs the same review pipeline locally (against a GitHub PR or your
local git branch/working tree), pulls non-secret tenant rules/config
from `GET /api/tenants/{id}/review-context` unless `--offline` is set,
and covers both `app.booppr.com` and `admin.booppr.com`.

```sh
make build-cli       # -> bin/boop
make install-cli     # -> ~/.local/bin/boop
boop doctor          # check gh auth, git, key, skill, OpenTUI, and session
boop review 'owner/repo#123'
boop review --base main
boop review 'owner/repo#123' --offline
boop review 'owner/repo#123' --remote
boop prompt 'owner/repo#123' > fix-prompt.md
```

The compiled command bundles Bun, OpenTUI's native renderer, the
OpenCode PTY binary, and the skill catalog, so it runs outside this
checkout. Building it requires Bun 1.4 or newer. Local PR reviews need
`gh`, `git`, and `OPENROUTER_API_KEY`; local git-diff reviews need only
`git` and `OPENROUTER_API_KEY`. See [../../docs/cli.md](../../docs/cli.md)
for the full command reference.

A terminal gets the full-screen OpenTUI stage view. A pipe or a CI job
gets concise plain-text stage transitions; the terminal mode needs a
TTY and no `CI` in the environment. `--no-tui` forces plain output and
`--verbose` keeps the runner's raw JSON logs. `bun run review` remains
the source-mode developer command.

In the terminal, Up/Down selects a phase and Enter expands its
sub-stage tree. The Activity panel tails the model's reasoning, tool
calls, and messages from the live stream files. Ctrl+K (Cmd+K where the
terminal delivers the meta modifier) opens the command palette: set the
model or clone mode, show the resolved
configuration, or queue a resume, partial, or full rerun. Configuration
changes apply to the queued rerun; changing the model forces a full
rerun so findings from the old model cannot be mixed into the new
review. The completed review stays on screen until
Enter or Q exits.

## Build

```
make docker-build
```

or:

```
docker buildx build --platform linux/arm64 \
  -t ghcr.io/michaelruelas/boop-runner:latest --push .
```

The Dockerfile supports `linux/amd64` and `linux/arm64`; the tokenade
binary comes from the release's static musl tarball for `TARGETARCH`, and a
pinned SHA-256 verifies the download.

## Required env (provided by the Job)

| Var | Source |
|---|---|
| `BOOP_GITHUB_TOKEN_PATH` | per-Job Secret (`<job-name>-github-token`); a narrowed installation token (`contents: read` for `review`, `contents: write` for `review-autofix`, `contents` + `pull_requests: write` for `coding`) mounted as a 0400 file |
| `BOOP_PROFILE` | Job template; `review`, `review-autofix`, `triage`, `planning`, `coding`, `coding-foreman`, or `learning` (the facet the run identity hashes; `coding` selects the coding mode below, `learning` the learning mode) |
| `BOOP_CODING_PLAN_ITEM_JSON` | coding mode; the durable plan item to implement (id, plan_id, branch, scope, definition of done) |
| `BOOP_LEARNING_CONTEXT_JSON` | learning mode; the stamped head-commit context (commit, linked pull requests and tickets, tenant themes, linked goals with criteria, linked verdicts) built by the receiver's dispatch executor from store rows |
| `BOOP_CODING_TEST_COMMAND` | optional; coding mode test-gate command. Unset = detected (Makefile `test` target, else npm `test`, else `go test ./...`); no detectable command fails the gate and ships nothing |
| `BOOP_FOREMAN_SLICE_JSON` | coding-foreman mode; one stage slice's inputs (slice kind, plan, items, verdicts, goal criteria) stamped by the receiver-side foreman workflow |
| `BOOP_DEFAULT_BRANCH` | coding mode; the pull request base branch. Unset = `PR_BASE_REF` or `main` |
| `BOOP_PROTECTED_BRANCHES` | optional; coding mode comma-separated protected branch names the push guard refuses |
| `PR_OWNER`, `PR_REPO`, `PR_NUMBER` | Job template |
| `PR_HEAD_SHA`, `PR_BASE_REF` | Job template |
| `BOOP_LLM_PROVIDER` | Job template; `openrouter` (default) or `opencode` |
| `OPENROUTER_API_KEY` | `boop-secrets`; credential for the OpenRouter provider |
| `OPENCODE_API_KEY` | optional; credential when `BOOP_LLM_PROVIDER=opencode` |
| `OPENROUTER_MODEL` | Job template (model id, e.g. `minimax/minimax-m3`) |
| `BOOP_REACTION_COMMENT_ID` | issue_comment trigger; attribution/telemetry only |
| `BOOP_JOB_DEADLINE_SECS` | Job template; the Job's `activeDeadlineSeconds` so the runner can budget its remaining wall time (BOOP-455). The adversary-traps pass and the STE polisher loop skip when the budget runs low and the pipeline goes straight to narrate + the summary POST. Unset/zero (local runs) = no budget signal, every stage runs |
| `BOOP_STE_LINT_ENABLED` | optional; `1` (default) runs the STE polisher loop, `0` bypasses it (the mechanical pass still records drift telemetry) |
| `BOOP_DECISIONS_ENABLED` | optional; `1` (default) uses the OpenRouter Decisions API (Jev) for the pipeline's closed questions; `0` disables the module |
| `BOOP_DECISION_MODEL` | optional; model id for the Decisions API (default `typesafe/jev-1.13`) |
| `BOOP_DECISION_MIN_CONFIDENCE` | optional; global 0-1 threshold override for every decision |
| `BOOP_DECISION_<NAME>` | optional; per-decision switch, e.g. `BOOP_DECISION_BOT_BUMP=1`. The BOOP-94 decisions all default off |
| `BOOP_DECISION_RULE_ESCALATE` | optional; `1` (BOOP-484) asks Jev which severity a project-rule violation should carry, applying it only when the answer clears the threshold. Default `0`: the escalator's regex decides every finding, exactly as it did before |
| `BOOP_DECISION_MINED_RULE_PROMOTE` | optional; `1` (BOOP-484) gates the rule miner's candidates behind a `noul`, promoting only the ones above threshold. Default `0`: every well-formed candidate is promoted, exactly as it was before |
| `BOOP_STE_MAX_DRIFT` | optional; maximum drift count the polisher accepts (default `0`, strict) |
| `BOOP_STE_MAX_ITERATIONS` | optional; hard cap on the polisher's adaptive loop (default `3`; the loop also stops early on no-improvement plateau, and a draft with ≤2 hard violations gets one attempt) |
| `BOOP_DECISION_STE_POLISH_ACCEPT` | optional; `1` asks Jev, once per iteration, whether each rewritten span kept its claim, its number and its hedge. A rejected span goes back to the text it had. Default `0`: no request is issued and the rewrite ships as the polisher wrote it |
| `BOOP_DECISION_STE_MEANING` | optional; `1` asks Jev, once after the loop, whether the draft the runner ships still says what the narrator's draft said. A drifted answer ships the input draft. Default `0`: no request is issued |
| `BOOP_LEARNINGS_FILE` | optional; where the repo-learnings document is seeded (default `/work/.boop/learnings.md`). Deliberately outside `/work/repo` — it is a BoopPr artifact, not part of the PR. |
