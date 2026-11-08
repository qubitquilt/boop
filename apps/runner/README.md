# boop-runner

The half of BoopPr that does the work. One-shot runner that reviews a
PR. Invoked as a Kubernetes Job by the boop-receiver when a
`pull_request` or `issue_comment` event with `@BoopPr` arrives.

## What it does

1. Mints a GitHub App installation token from the App credentials in
   the environment.
2. Clones the PR at `PR_HEAD_SHA` into `/work/repo`.
3. Reads the boop skill (`SKILL.md` + the seven lens files + the
   persona resource) from the ConfigMap mount. Reads go through the
   [rtk adapter](#rtk-adapter-qub-85) (QUB-85) for compression;
   the adapter falls back to raw `fs.readFile` when rtk is
   disabled or the binary is missing.
4. Runs the multi-expert pipeline:
   - **walkthrough** — one LLM call generates a human-readable
     PR summary that every expert consumes as shared context.
   - **classify** — one LLM call tags the PR type so dispatch
     can pick the right experts.
   - **N experts in parallel** — one LLM call per active lens,
     with the lens file as system prompt and walkthrough + diff
     as user message.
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

## Build

```
make docker-build
```

or:

```
docker buildx build --platform linux/arm64 \
  -t ghcr.io/michaelruelas/boop-runner:latest --push .
```

The Dockerfile supports `linux/amd64` and `linux/arm64`; the
per-arch rtk tarball is selected from the GitHub release via
`TARGETARCH` and a pinned SHA-256 verifies the download.

## Required env (provided by the Job)

| Var | Source |
|---|---|
| `GITHUB_APP_ID` | `boop-secrets` |
| `GITHUB_APP_INSTALLATION_ID` | Job template (`__INSTALLATION_ID__` from `X-GitHub-Installation-ID` header) |
| `GITHUB_APP_PRIVATE_KEY` | `boop-secrets` |
| `PR_OWNER`, `PR_REPO`, `PR_NUMBER` | Job template |
| `PR_HEAD_SHA`, `PR_BASE_REF` | Job template |
| `OPENROUTER_API_KEY` | `boop-secrets` |
| `OPENROUTER_MODEL` | Job template (model id, e.g. `minimax/minimax-m3`) |
| `BOOP_REACTION_COMMENT_ID` | issue_comment trigger; attribution/telemetry only |
| `BOOP_JOB_DEADLINE_SECS` | Job template; the Job's `activeDeadlineSeconds` so the runner can budget its remaining wall time (BOOP-455). The adversary-traps pass and the STE polisher loop skip when the budget runs low and the pipeline goes straight to narrate + the summary POST. Unset/zero (local runs) = no budget signal, every stage runs |
| `BOOP_RTK_DISABLED` | optional; `1` bypasses the rtk adapter (pre-QUB-85 reads) |
| `BOOP_STE_LINT_ENABLED` | optional; `1` (default) runs the STE polisher loop, `0` bypasses it (the mechanical pass still records drift telemetry) |
| `BOOP_DECISIONS_ENABLED` | optional; `1` (default) uses the OpenRouter Decisions API (Jev) for the pipeline's closed questions; `0` disables the module |
| `BOOP_DECISION_MODEL` | optional; model id for the Decisions API (default `typesafe/jev-1.13`) |
| `BOOP_DECISION_MIN_CONFIDENCE` | optional; global 0-1 threshold override for every decision |
| `BOOP_DECISION_<NAME>` | optional; per-decision switch, e.g. `BOOP_DECISION_BOT_BUMP=1`. The BOOP-94 decisions all default off |
| `BOOP_DECISION_RULE_ESCALATE` | optional; `1` (BOOP-484) asks Jev which severity a project-rule violation should carry, applying it only when the answer clears the threshold. Default `0`: the escalator's regex decides every finding, exactly as it did before |
| `BOOP_DECISION_MINED_RULE_PROMOTE` | optional; `1` (BOOP-484) gates the rule miner's candidates behind a `noul`, promoting only the ones above threshold. Default `0`: every well-formed candidate is promoted, exactly as it was before |
| `BOOP_STE_MAX_DRIFT` | optional; maximum drift count the polisher accepts (default `0`, strict) |
| `BOOP_STE_MAX_ITERATIONS` | optional; hard cap on the polisher's adaptive loop (default `5`; the loop also stops early on no-improvement plateau) |
| `BOOP_LEARNINGS_FILE` | optional; where the repo-learnings document is seeded (default `/work/.boop/learnings.md`). Deliberately outside `/work/repo` — it is a BoopPr artifact, not part of the PR. |
