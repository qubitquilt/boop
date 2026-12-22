# Workflow engine for PR review

This document picks the workflow engine that drives the staged PR review
(QUB-87). It captures the tradeoffs so a future change can revisit the
choice with the same evidence.

## The shape of the work

The runner today is one process. It runs six macro stages in order
(`STAGES` in `apps/runner/src/lib/workflow.ts`):

1. `handshake` — mint a GitHub App installation token.
2. `fetch` — clone the PR (and load + run the BOOP-8 setup
   manifest).
3. `sniff` — run the multi-lens LLM review.
4. `summary` — post the summary comment.
5. `inlines` — post the inline comments.
6. `cleanup` — resolve/minimize prior Boop artifacts on re-reviews.

Step 3 ("run the review") is itself a multi-agent workflow. The
LLM classifies the PR, dispatches one or more tool-using experts
through a bounded pool (each with bash, file-read, and test-runner access scoped to
the PR), collects the findings, runs the validator challenge →
refine loop to catch things that "stick out as potentially wrong",
and finally produces a single cohesive narrative. The macro stage 3 is
the `sniff` stage; the 32 inner sub-stages are the `review`
sub-workflow.

A failure at any step kills the run. The status thread shows
progress, but the controller behind it is opaque.

The target shape is a two-level state machine. At the macro level
the runner walks six ordered stages. At the sub level, the `sniff`
macro-stage walks a sub-workflow of 32 ordered sub-stages, with
a bounded challenge/refine loop. Each stage and sub-stage has a
quality gate. Each has bounded retry. Sub-stages already recorded
as passed by a prior run skip silently; a macro stage that finds
itself already passed aborts the run (see "Choice" below).

## Macro-stages (top level)

| id          | status label | what it does                                           |
| ----------- | ------------ | ------------------------------------------------------ |
| `handshake` | `auth`       | Mint a GitHub App installation token.                  |
| `fetch`     | `clone`      | Clone the PR at the head SHA.                          |
| `sniff`     | `review`     | Run the multi-expert review sub-workflow.              |
| `summary`   | _(silent)_   | Post the summary comment.                              |
| `inlines`   | _(silent)_   | Post the inline comments.                              |
| `cleanup`   | _(silent)_   | Resolve / minimize prior Boop artifacts on re-reviews. |

`runNarrator` in the macro `sniff` stage is no longer a single
LLM call; it is the sub-workflow executor (the `narrate` sub-stage
that calls `runNarrator` for the boop prompt). The "review"
status line is posted once at the start of the macro `sniff` stage
and covers the whole sub-workflow (so the user-visible surface stays
the same; see QUB-93).

## Sub-stages inside `sniff` (review sub-workflow)

| id                    | what it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pr-narrative`        | BOOP-PR-META: load or author the PR grounding narrative (local mode only; production has no `BOOP_PR_META_DIR`, so the stage no-ops). Reused verbatim when the head SHA is unchanged, amended when the head moved. Failure is non-fatal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `walkthrough`         | Generate a human-readable 10–20 sentence PR summary. Every expert consumes it as shared context. Tool-enabled when `BOOP_TOOLS_ENABLED≠0` (10-min timeout; 60s no-tools single-shot otherwise). Failure is non-fatal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `classify`            | Identify the type of PR (bug fix, feature, refactor, docs, test-only, infra, etc.). The classification drives the expert selection in the next sub-stage. Fail-forward: a degraded classification dispatches the fallback panel and the narrator caps review confidence at `medium`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `dispatch`            | Pick the experts (1..N) and run them through a **bounded pool** (`BOOP_EXPERT_CONCURRENCY`, default 3 in flight; 1 is the old sequential run). Each expert is an independent model call with the lens file as system prompt and the walkthrough + diff as user message, tool surface scoped to the PR. Partial-failure tolerant: a single expert failure lands in `state.failedExperts` and the run continues with the surviving findings. The panel's order is the panel's order whatever finishes first, so the review reads the same every run. Each completed expert is snapshotted to `expert-progress.json` (see below).                                                                                                                                                                                                                                 |
| `gather`              | Collect the findings from every expert into a single `state.findings` array (de-dup by finding id).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `kill-filter`         | Mechanical pre-narrate gate. Drops orphan findings (no path:line), underweight bodies, and duplicate (path,line,lens) candidates; survivors carry `posted=true`, rejections move to `state.rejectedFindings`. Both groups POST to the receiver for the kill-filter ratio panel. Exception (BOOP-360): a finding stamped `kind: "non-issue"` survives the no-anchor rule — it renders in the summary's Non-Issues section and is counted as `non_issues`, apart from `kept`, in the artifact.                                                                                                                                                                                                                                                                                                                                                                   |
| `prior-findings`      | On a re-review, fetch the prior run's findings and classify each as fixed / still-open / not-verifiable against the new HEAD; the narrator opens with the triage. Local runs seed from the per-PR run index.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `meta-review`         | The challenge → refine loop (below): the validator issues per-finding verdicts (`confirmed / rejected / revised`), rejected findings never reach the narrator, and affected experts get one bounded refine re-pass per iteration. Capped by `BOOP_META_REVIEW_PASSES` (default 2, floor 1); fail-forward.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `narrate`             | Once the challenge loop settles, the narrator produces a single cohesive summary + the inline-comment set from the surviving findings. On a narrator-side SDK/parse failure, a partial-failure review is synthesized from the experts' findings (findings ship, confidence `low`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ste-lint-mechanical` | Mechanical pass: runs `lib/ste-lint.ts` against the narrator's draft and records the drift count. No LLM call. Always runs when a review was produced; silently skipped on parse-failed reviews (the macro summary stage still rejects with the canonical reason).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ste-lint-polisher`   | Adaptive loop that drives a dedicated STE polisher agent (`skills/boop/agents/ste-polisher.md`) until the drift count drops to or below `BOOP_STE_MAX_DRIFT` (default 0), the loop plateaus (two consecutive iterations without improvement, or one once best drift is ≤ 2), two consecutive iterations fail (SDK abort / timeout / parse error — the consecutive-failure stop), the polisher signals no improvement, or the iteration budget (`BOOP_STE_MAX_ITERATIONS`, default 3) is exhausted. Drafts starting at ≤ 2 drift get a 1-iteration budget (BOOP-66 small-drift polish budget). The polisher's prompt is narrow — the draft + a surface-scoped violation list. The loop is best-effort: every stop path returns the best version seen (the input draft when nothing improved), never a failure. Skipped entirely when `BOOP_STE_LINT_ENABLED=0`. |

The bounded challenge/refine loop is the cost-control knob.
Worst-case expert cost is `2 * (initial + refine re-pass for some
subset)` per iteration of the loop. The experts run in a bounded
pool, so the wall time is the **slowest expert in each wave**, not
the sum of the wave; the 15-min per-expert timeout and the 30-min
`activeDeadlineSeconds` are what keep a wave inside budget. A panel
of 10 at 3 in flight is four waves, which the default deadline does
not fit — a tenant that earns that panel needs
`runner_resources.active_deadline_seconds` raised.

Three engine-level notes the stage table doesn't carry:

- **Dispatch snapshot is the real resume for the expensive stage.**
  `runExperts` reads `expert-progress.json`
  (`BOOP_DISPATCH_SNAPSHOT_PATH`; the local CLI points it at
  `<workdir>/expert-progress.json`, and the receiver does not set it
  today, so a production retry starts the panel over)
  on entry and rewrites it after every expert finishes — completed
  experts, their findings, telemetry, and failures. A 402-cascade
  retry picks up where the previous attempt died instead of paying
  for every expert again. An expert that FAILED stays out of the
  completed list, so the next attempt runs it again — the panel is
  re-earned, not skipped — and the failed list carries the names a
  prior attempt lost.
- **BOOP-65 stream sinks.** Every SDK-carrying sub-stage streams
  its raw events to `<streamsDir>/<runId>/<stage>/<stage>.jsonl`
  (+ `.summary.md` + `meta.json`). A throw mid-call leaves the
  partial stream on disk — the operator can read what the expert
  was doing when it died.
- **Setup manifest inside fetch.** The BOOP-8 `.boop/setup.yaml`
  load + run happens at the end of the `fetch` macro stage, before
  `sniff` starts; the manifest's test list feeds the narrator's
  `<available-tests>` block.

## Candidates

| Engine                | Guarantees                                        | Cost                        | New infra                        | Misfit                                                                                                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------- | --------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Temporal              | Strong (durable timers, signals, child workflows) | New control plane + workers | Temporal cluster + DB            | Too much; the macro workflow has 6 stages + a sub-workflow with 12 sub-stages. Temporal pays off when the workflow is long-lived or the team needs queryable state.                                                                                                                                            |
| Custom K8s controller | Full control                                      | New controller + CRDs       | Controller Deployment + RBAC     | More Go code than the runner itself; we would be re-implementing a workflow engine for one workflow.                                                                                                                                                                                                           |
| Argo Workflows        | Already in cluster (or trivially added)           | Moderate                    | Argo Workflows CRDs + controller | Limited retry policy per step; resume semantics are WorkflowTemplate-version-sensitive. A WorkflowTemplate change while a run is in flight can orphan the run. The DAG / fan-out it provides is appealing, but the dispatch is a bounded pool inside one Job and we'd still be wiring state into a side store. |
| Stateful Job chain    | K8s-native                                        | Minimal                     | None                             | The orchestrator lives in the runner pod; state is persisted outside the pod. Resume depends on whatever external store we pick.                                                                                                                                                                               |

## Choice

**Stateful Job chain. State lives in the GitHub status comment.**

> **Superseded in part (Phase 1 DBOS orchestrator, `ADR-WORKFLOW-B-02`,
> `BOOP-520`–`BOOP-531`; Wave B durable state, `BOOP-367`).** The runner
> still executes its internal stages inside one K8s Job per run, but two
> load-bearing pieces below have been replaced:
>
> 1. **Workflow-level orchestration** (idempotent enqueue, per-repo
>    serialization, durable `Recv` wait across receiver restarts, and
>    terminal reconciliation) now runs on **DBOS Transact** in-process
>    inside `boop-receiver` (`BOOP_ORCHESTRATOR_DBOS=1`, system tables in
>    the receiver's Postgres under the `dbos` schema; see
>    [ADR-WORKFLOW-B-02](./adrs/ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16.md)
>    and [receiver.md](./receiver.md#the-durable-orchestrator-boop-523boop-530)).
> 2. **Per-stage state** inside the runner moved from the GitHub status
>    comment to the receiver's durable store (`run_stage_events` /
>    `run_stage_state`), with durable retry budgets and downstream
>    retrigger cascades; the status comment remains the user-visible
>    mirror and degraded-mode fallback.
>
> The runner's internal stage contract is
> [workflow-contract.md](./workflow-contract.md); this document keeps
> the history of how the engine got here.

The runner becomes an internal state machine. Macro-stages are a
flat list in `apps/runner/src/lib/workflow.ts`. The `sniff`
macro-stage's `run` is a sub-workflow executor that walks a flat
list of sub-stages. A small `withRetry` helper applies a
bounded-attempt / exponential-backoff policy to any stage or
sub-stage. The runner persists the list of passed stages (and
passed sub-stages) to the existing GitHub status comment (in a
hidden HTML comment, e.g.
`<!-- boop-state: {"passed":["handshake","fetch"],"sub":{"sniff":["classify"]}} -->`)
after every stage passes (`github/markers.ts` read/write helpers).

A re-submitted Job for the same head SHA inherits the same
`BOOP_STATUS_COMMENT_ID` and reads the previous state from the
comment — but the executed behaviour is **duplicate-detection, not
resume**. The macro executor treats any already-passed stage as a
hard abort: it logs `another pod already passed […]; refusing to
duplicate the review`, posts `failed`, and exits, so a second pod
can never double-post a summary or re-run the review. Sub-stages
inside `sniff`, by contrast, skip silently when already passed
(the resume log line fires, the walk continues). The resume
mechanism that actually pays off for the expensive stage is the
dispatch snapshot, not the state marker — see
"Dispatch snapshot" below.

## Why this fits

- **No new infra.** The runner is already a single K8s Job per PR; we
  keep that shape. The state is already in a place the runner writes
  (the status comment). The re-trigger path already exists in the
  receiver's dedup.
- **Reuses durable GitHub storage.** The status comment is the same
  surface users already see. A failed run's state is not lost when the
  pod dies — it lives in the comment thread.
- **Idempotency surface is small.** The runner's externally-visible
  writes are: status-comment PATCHes, summary-comment POST, inline
  comments POST, resolve/minimize GraphQL calls. The runner already
  swallows status-comment PATCH failures (best-effort). The other
  writes need explicit idempotency on resume (see below).
- **No new RBAC.** The runner's service account is unchanged.
- **No new container images.** The runner image is unchanged; the
  receiver image is unchanged; the ConfigMap is unchanged.
- **Sequential experts are native.** Each expert is a separate
  model call within the same runner pod, run one at a
  time — the 2026-08-29 boop-214 incident had OpenRouter rejecting
  parallel dispatches with 402 in_flight_budget_exhausted, so the
  dispatch ran one expert at a time, and the per-expert snapshot
  recorded progress as each call returned. It runs through a bounded
  pool again (`BOOP_EXPERT_CONCURRENCY`, default 3): the in-flight
  budget is the account's, so the bound stays and the wall time goes
  back to "the slowest expert in a wave". The 30-min
  `activeDeadlineSeconds` is the wall-clock ceiling.

## Tradeoffs

- **State is best-effort.** A status-comment PATCH that fails leaves
  the runner's in-memory state ahead of the comment. The next stage
  PATCH will overwrite, but a hard pod kill between two PATCHes means
  a re-trigger sees a slightly stale state. Mitigation: the durable
  store is the source of truth; when it is unreachable the runner
  re-derives the "passed" list from the hidden `boop-state` marker in
  the status comment (there is no visible timeline), and a stage
  whose output side effects (summary post, inlines post) already
  landed in GitHub still counts as "passed".
- **Idempotency for summary and inline comments.** Re-running the
  summary stage would post a duplicate summary comment. Re-running the
  inlines stage would post duplicate inline comments. Both dedup
  surfaces exist today (`github/markers.ts`):
  - Summary: `postReview` looks for an existing bot comment carrying
    the `<!-- boop-head-sha: <sha> -->` marker (or the newer
    `<!-- boop-review-id: <uuid> -->`) for this run and updates it
    instead of posting a duplicate.
  - Inlines: every posted inline embeds
    `<!-- boop-inline: path:line:hash -->`; `listExistingInlineComments`
    intersects the candidate set against that and skips duplicates.
  - QUB-92 shipped the gate; the marker constants live in
    `github/markers.ts`.
- **Status-comment size.** The state marker adds ~200 bytes per run
  (a JSON blob with `passed` + `sub` arrays). The comment trim path
  already handles 60 KB; this is well under the budget.
- **Single comment per head SHA.** The dedup key is the head SHA, so
  a single review = a single comment = a single state container. No
  fan-out concerns.
- **Bounded challenge loop.** The meta-review sub-stage is a
  challenge → refine loop capped by `BOOP_META_REVIEW_PASSES`
  (default 2, floored at 1): each pass runs the validator
  (confirmed / rejected / revised verdicts), then gives the
  affected experts one bounded refine re-pass. It is fail-forward:
  after the cap, the run posts whatever survived. A one-shot
  meta-review (single re-pass, no validator) remains only when
  `BOOP_VALIDATE_ENABLED=0`.
- **Expert cost is variable.** The panel is 1..N experts: the
  review-depth budget holds it at 10 and the tenant's tier quota
  caps it further. The depth budget does not apply on the
  soft-fail path, and there the tier quota alone caps the panel,
  so the panel can run past 10. The cost model per run is
  walkthrough + classifier (+ pr-narrative in local mode) + N
  experts + validator + narrator + 0..N polisher calls (+ any
  refine re-passes), every call bounded by the layered stop
  conditions (`maxCost(0.5)`, `maxTokensUsed` 400k, step cap) and
  the per-call timeouts. The Dashboard data layer will show the
  actual cost per run; if it balloons, the operator can constrain
  the orchestrator (cap N, or constrain the expert pool).

## What we are not picking, and why

- **Temporal.** The control plane is the dominant cost. We have one
  macro workflow with a sub-workflow; Temporal is overkill. We can
  revisit if the workflow grows (long-running reviews, multi-PR
  aggregations).
- **Custom K8s controller.** A controller is justified when many
  workflows share the same engine. Boop has one macro workflow; the
  runner is the engine. A controller would be a layer of indirection
  on top of the runner, not a replacement.
- **Argo Workflows.** Argo is the natural fit if the team already
  runs it for other workflows and is comfortable with its retry and
  resume semantics. Today we do not depend on Argo for anything else;
  adding it for one workflow is a net increase in moving parts. The
  DAG / fan-out it provides is appealing, but the dispatch is a
  bounded pool by design (the account's in-flight budget is the
  bound, not a fan-out), so the fan-out would go unused anyway.

## Migration shape

The migration lands in nine stacked PRs. Each PR is self-contained
and the existing test suite passes end-to-end at every step.

### Macro-stages (the original QUB-87 plan)

1. **QUB-88 — spike (this PR).** Engine choice + sub-workflow shape.
2. **QUB-89 — define macro-stages.** Refactor `run()` so each macro
   stage is a named async function. No behavior change. New
   `apps/runner/src/lib/workflow.ts` exports the macro list and the
   executor. The `sniff` macro-stage is a thin wrapper around the
   sub-workflow (initially a single-step sub-workflow that calls the
   current `runNarrator` — same behavior as before).
3. **QUB-90 — add gates.** Each macro stage gets a gate that checks
   its output. Gate failures are logged and surface in the status
   thread. No behavior change on the happy path; the new code path
   is exercised by new tests.
4. **QUB-91 — add retry.** A `withRetry(stage, fn, opts)` helper
   applies a bounded-attempt / exponential-backoff policy. Behavior
   change: a transient stage failure retries instead of failing the
   run. The knobs live on `deps` (`stageMaxAttempts` /
   `stageBackoffBaseMs` / `stageBackoffMaxMs`, defaults 3 / 1000ms /
   30000ms in `workflow.ts`) and are set by tests and the CLI —
   there are no `BOOP_STAGE_*` env vars.
5. **QUB-92 — duplicate detection.** The runner reads the
   passed-stages list from the status comment on startup. A
   macro stage that finds itself already passed aborts the run
   (refusing to duplicate the review); the summary and inlines
   surfaces carry their own dedup markers (head-SHA / review-id
   for the summary, boop-inline for each inline).
6. **QUB-93 — keep status thread parity.** A new test pins the
   status-thread surface (emoji, short labels, ordering) so the
   staged runner produces the same user-visible thread as today's
   one-shot runner. The sub-stages inside `sniff` are silent (no
   new status lines) — the existing "review" status line covers
   the whole sub-workflow.

### Sub-stages (the multi-expert review)

7. **QUB-94 — classify.** Add the `classify` sub-stage. The
   classifier is a small LLM call (or a deterministic check) that
   identifies the PR type. Its output drives the expert selection
   in `dispatch`.
8. **QUB-95 — dispatch + parallel experts.** Add the `dispatch`,
   `gather`, and `narrate` sub-stages. The orchestrator picks
   experts; the runner runs them as model calls
   completions (parallel originally, sequential after the Q3 2026
   in-flight-budget fix, a bounded pool again since 2026-11);
   `gather` collects the findings; `narrate`
   produces the summary + inlines. This is the most expensive PR
   (token cost and wall time both grow).
9. **QUB-96 — meta-review with bounded re-pass.** Add the
   `meta-review` sub-stage. The meta-reviewer scans the gathered
   findings; if anything sticks out, it dispatches a re-pass of
   the specific experts that produced those findings. Bounded to
   one re-pass per run.

## Open question for the team

RESOLVED. The summary comment's head-SHA marker lives in
`apps/runner/src/lib/github/comments.ts` (`postReview`; `github.ts`
is now a shim over `github/{auth,comments,markers}.ts`), and the
inline gate has its equivalent marker:
`<!-- boop-inline: path:line:hash -->` per posted inline
(`github/markers.ts`), deduped via `listExistingInlineComments`. The
body-hash variant of the key distinguishes two findings at the same
line (e.g. security + style).

## See also

- [workflow-contract.md](./workflow-contract.md) — the durable
  workflow engine contract: ordered stages, criteria gates, the
  retrigger cascade, durable state, the retry budget, and the failure
  budget (BOOP-367). This document is the history; that one is the
  contract.
