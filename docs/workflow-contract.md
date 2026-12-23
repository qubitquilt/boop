# Durable workflow engine contract

The contract the runner's staged review obeys. It is written before the
code that implements it, so every Wave B change has a clause to point at
and a test to prove.

[workflow-engine.md](./workflow-engine.md) explains why the runner is a
stateful Job chain and how the state used to live. This document says
what the state machine guarantees once the Wave B work lands.

Read this before editing
[apps/runner/src/lib/workflow.ts](../apps/runner/src/lib/workflow.ts)
or the receiver's stage store. The change discipline that governs the
edit lives in
[agents/change-discipline.md](./agents/change-discipline.md).

## The shape of the workflow

The runner is one process that walks two ordered lists.

1. The **macro stages** — `STAGES` in `apps/runner/src/lib/workflow.ts`:
   `handshake`, `fetch`, `sniff`, `summary`, `inlines`, `fix`, `cleanup`.
2. The **sub-stages** inside `sniff` — `REVIEW_SUB_STAGES`: the
   `checkpoint` … `record-risk-areas` chain. `scope` sits between
   `checkpoint` and `select`: it establishes the review scope (the
   diff range and the changed-file set) that every later stage reads.

Both lists are the single source of truth. Execution order, cascade
order, the order the admin and tenant consoles draw, and the order the
receivers store stage rows in all read the same two arrays. A stage that
is not in an array does not run.

## The clauses

### C1 — Ordered stages

A stage runs only after every stage before it in its list has passed.
The lists are ordered; order is part of the contract, not an
implementation detail. Adding a stage in the middle is a breaking
change for the cascade, the resume path, and the consoles.

The contract is machine-readable: the stage tables at the end of this
document list every stage in order, and
`apps/runner/src/lib/workflow.contract.test.ts` fails when the
document and the code disagree.

### C2 — Criteria gates

Every stage declares a gate. The executor calls the gate before the
stage runs; the gate reads state, context, and dependencies and answers
one of two ways:

- `ok: true` — the stage runs.
- `ok: false` with a reason — the stage does not run, and the reason
  is surfaced to the user.

A gate is a **read**. It does not mutate state and does not write
outside the runner. That is what makes a gate safe to re-evaluate on
resume: evaluating a gate twice must produce the same answer.

Each stage's gate has a **precondition**: the fact the gate checks
before it lets the stage run. The precondition is a closed vocabulary,
so the contract test can check the gate against it instead of against
prose:

| Precondition     | The gate requires                                  | Stages                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `always`         | nothing — the gate is open for any state           | handshake, sniff, fix, checkpoint, context-gathering, scope, select, repo-context, ci-artifact, rules, code-graph, learnings, mined-rules, risk-areas, prior-adjudications, assignment, plan, packet-dispatch, orchestrator, gather, obligations, kill-filter, pre-existing-gate, prior-findings, relevance-provenance, meta-review, adversary, narrate, reflection, mined-rules-miner, record-provenance, record-risk-areas |
| `openrouter-key` | `state.providerApiKey`                             | pr-narrative, walkthrough, survey                                                                                                                                                                                                                                                                                                                                                                                            |
| `octokit`        | `state.octokit`                                    | fetch                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `review`         | `state.review`                                     | ste-lint-mechanical                                                                                                                                                                                                                                                                                                                                                                                                          |
| `review-summary` | `state.review` and `state.review.summary`          | summary, inlines, cleanup                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ste-drift`      | `state.review` and a numeric `state.steDriftCount` | ste-lint-polisher                                                                                                                                                                                                                                                                                                                                                                                                            |

The contract test exercises every gate twice: once against a state that
violates the precondition, where the gate must answer `ok: false`, and
once against a state that satisfies it, where the gate must answer
`ok: true`. A gate that drifts from its documented precondition fails
the suite.

### C3 — Retrigger cascade

A retrigger names one stage and asks for it to run again. The
contract:

- Retriggering stage **S** re-runs **S and every stage after S** in the
  same list.
- The stages **before S** keep their passed state — with one
  exception. The stages the rest of the pipeline needs — `handshake`
  (the installation token), `fetch` (the clone), and `sniff` (the
  review) — re-run even when a prior pod passed them, because a pod
  that starts fresh has to rebuild them. A pod without them cannot
  post a summary, whatever the operator asked for.
- Retriggering a stage that has not passed yet is a no-op: there is
  nothing to retrigger.
- Retriggering the last stage in a list re-runs only that stage.
- A macro retrigger and a sub-stage retrigger are separate requests.
  Retriggering the sub-stage `survey` re-runs `survey` and the
  sub-stages after it, and does **not** re-run the macro stages.
  Retriggering the macro stage `sniff` re-runs `sniff` and the macro
  stages after it.
- A retrigger that names a stage the runner does not know **fails
  the run** with that name in the reason. The request is resolved as
  a whole: a scope the runner does not know, or a stage name that is
  not in that scope's own list, is unknown. The runner owns the stage
  vocabulary, so a name it does not recognize must not move the
  cascade — and it must not be read as "no retrigger was asked for",
  which would find the prior pod's state and post the
  duplicate-detection abort: a message about another pod for a
  request that named a stage that does not exist.
- **Without a retrigger the run keeps the behavior it has.** A macro
  stage a prior pod passed stops the run, and a sub-stage a prior pod
  passed is skipped silently.

The cascade is _downstream only_, and that is what keeps the cost
bounded. A retrigger of `inlines` re-posts the inlines, the fix pass,
and the cleanup; the summary keeps its posted state, and the review is
rebuilt because the inlines need it. A retrigger of `sniff` pays for
the review again, which is what the requester asked for.

When the head SHA moved, the `checkpoint` sub-stage (BOOP-301)
decides whether the re-review may narrow to the delta, and the
range-diff (BOOP-302) reports how the diff changed. The cascade does
not change either decision: it re-runs the stages, and those stages
read the narrowed range.

### C4 — Durable stage state

The set of passed stages and the set of passed sub-stages live in a
durable store that outlives the pod. The runner writes the state after
every stage passes and reads it back on start.

The GitHub status comment carries the same state in a hidden marker.
That marker is a **mirror for observability**, not the source of
truth. Two rules follow:

- The runner reads the durable store first. The status comment is the
  fallback when the store is unreachable, and the run continues with
  the state it can recover.
- The runner keeps writing the marker. The status thread is the
  user-visible surface and it does not change.

A pod death between two state writes must not lose the state of the
stages that already passed.

**Split between DBOS system tables, stage state, and status comment.**
Phase 1 (`ADR-WORKFLOW-B-02`) introduces a receiver-hosted DBOS
orchestrator (`dbos.*` system tables in Postgres) above the runner's
internal pipeline. The three state surfaces have distinct owners and do
not duplicate each other:

- **DBOS system tables (`dbos.*`, receiver-owned):** workflow-level
  lifecycle — idempotent enqueue (`workflow_id = review:{run_id}`),
  per-repo queue serialization, step checkpoints (`submit-review-job`,
  `project-running`, `reconcile-terminal`), and the durable `Recv` wait
  for the runner's terminal POST.
- **Stage store (`run_stage_events` / `run_stage_state`, receiver DB,
  runner-written):** per-stage pass/fail state and durable retry budgets
  for the runner's internal macro stages and sub-stages (this contract,
  clauses C1–C11).
- **GitHub status comment (`boop-state` marker):** user-visible progress
  mirror and degraded-mode fallback when the receiver store is
  unreachable. It never owns workflow scheduling or retry truth.

### C4a — Append-only stage events

The durable state (C4) is a **projection**, not a separate truth. Every
status change and every attempt a stage spends is appended to
`run_stage_events`, and `run_stage_state` is what those events fold to:
a terminal outcome is never erased by a later `running` event, and a
stage's attempt count never goes backwards. An event that changes neither
the status nor the count is not appended, so the runner's whole-state
write does not grow the stream with every stage that already passed.

Both reads keep the shape C4 promises. `run_stage_state` is still the row
the runner reads back on start and the status comment is still the mirror,
so a pod death between two writes costs the run only the stage that was in
flight. A row copied to a retrigger's new run copies its events with the
spent attempt counts zeroed: the budget is per run (C5).

### C5 — Durable retry budget

A stage's retry budget is bounded: three attempts by default, with
exponential backoff. The attempt count lives in the durable store next
to the stage state, so a pod death between two attempts does not reset
the budget. A stage that already spent its whole budget fails closed
without retrying again.

The budget is a ceiling, not a per-pod allowance. The count of the
attempts a stage has spent travels with the durable state, and the
next pod continues from that count: it gets the attempts that are
left, and no more. A stage that keeps retrying forever is the full
workflow failure the budget exists to prevent.

When the durable state cannot be read, the runner does not know what a
stage has already spent, and every stage starts with a fresh budget.
That is a degraded run, and it says so: the run records that the
budget reset, so an operator can tell a budget that held from a budget
that did not.

A budget _write_ that does not land is a different fact. The pod still
holds the count, and the budget only resets if the pod dies. The run
records that separately, because an operator reading "the budget reset"
when the write merely failed would look for the wrong thing.

The budget is per stage and per run. A retrigger starts a fresh budget
for the stages it re-runs, because a retrigger is a new request.

A macro stage's count is booked under its own id. A sub-stage's count
is booked under the macro stage it lives in, so the two halves of the
pipeline never share a budget. A sub-workflow that runs without its
host books under `unscoped`, a value of its own: the empty scope is
the macro stage's, and a sub-stage booked there would collide with a
macro stage's own count. Only the sniff stage runs a sub-workflow and
it always sets the host, so the run logs the case rather than relying
on it.

The two facts above live in the pod that observed them. A pod that
dies takes them with it: the next pod reads the store and learns what
the store knows, which is the attempt count and nothing else.

### C6 — Stage observability

Every stage is an observable entity. For a given run, the operator can
read, independently and together:

- the stage's status and timing,
- the artifacts the stage produced (prompt, response, diff, summary,
  logs),
- the telemetry the stage spent,
- the metadata the stage recorded.

The stage row carries the scope (the macro stage a sub-stage lives
in), the outcome, and the attempt count. Every artifact carries the
stage it belongs to, and the receiver links them, so a stage's
artifacts can be read on their own and as part of the run. Telemetry
that belongs to a stage is scoped to that stage instead of being only
an aggregate for the run.

### C7 — Verdict evaluation

A stage's completion is evaluable as a verdict. The local gate answer
is the default verdict. The decisions API (jev) can override that
answer when the switch is on.

The switch is **off by default**. With the switch off, no request is
issued and the local verdict is used unchanged — the same convention
the other decisions in `apps/runner/src/lib/decisions/` follow.

### C8 — The failure budget

A _full workflow failure_ is a run that ends with status `failed` and
no usable review. These must be exceedingly rare. The contract keeps
them rare by making the number of ways to fail a whole run small and
explicit:

- A stage is either **closed** (its failure ends the run) or
  **forward** (its failure is absorbed, the run continues, and the
  degradation is recorded).
- The closed set is fixed. Adding a closed stage is a contract change
  and needs its own ticket.
- A closed stage still retries within its budget before it fails the
  run (C5).
- Every forward stage records why it degraded, so a partial result is
  explicit rather than silent.

The closed stages are `handshake`, `fetch`, `sniff`, `summary`,
`inlines`, `cleanup` at the macro level, and `scope` and `gather` at
the sub level.
Everything else forwards. The mode is a field on the stage in
`apps/runner/src/lib/workflow.ts`, the table at the end of this
document is the published form, and the contract test fails when the
two disagree or when the closed set grows.

The field is the contract's data. The executor does not consult it
yet: the cascade (BOOP-368, BOOP-369) and the durable retry budget
(BOOP-373) are where a stage's mode starts to decide what happens to
the run.

### C9 — Stage visualization

The operator sees the stages. Both consoles draw the same list, in the
same order, with the same facts per stage: whether the stage passed,
failed, or is retrying; the artifacts it produced; the telemetry it
spent; and the metadata it recorded.

The consoles read the stage-observable entity (C6), not the durable
state (C4). The two are different things: the state says what the
state machine decided, the entity says what happened.

The contract for the consoles is that they match — the admin console
and the tenant console render the same stage list with the same
fields, and a stage that exists in one exists in the other. The shared
`StageTimeline` component in `packages/ui` is how that is true by
construction: both consoles render the same component, so a stage one
shows the other shows too.

### C10 — Frozen prompt inputs

The review sub-workflow has a freeze point: the `scope` sub-stage,
which establishes the diff range and the changed-file set every later
stage reads. Prompt-feeding data captured at or before that point —
the PR coordinates and narrative, the tenant prompt documents, the
resolved feature flags, the run model, and the wall-clock budgets — is
threaded through `Ctx`/`State` and does not move for the rest of the
run. The decision switches and thresholds are the exception: the
decision gate reads them at request time, so they stay live and appear
as known gaps below.

After the freeze, a stage may read a prompt-feeding input only if the
stage's manifest names it. The manifest is `FREEZE_MANIFEST` in
`apps/runner/src/lib/prompt_inputs.ts`, over the inventory in the same
file: every environment read classified as prompt, model, decision, or
budget; every runner feature flag; the repository config the run reads;
and the runtime-mounted skill resources. A macro stage after `sniff`
and every sub-stage after `scope` is in the manifest.

An input read live after the freeze is a **known gap**, not an
undocumented one: `KNOWN_GAPS` names the input and the owner who has to
make it attributable (or who deliberately keeps it live). The contract
is executable in `apps/runner/src/lib/prompt_inputs.test.ts`. It fails
when a new environment read is unclassified, when a feature flag is
missing from the inventory, when a post-freeze stage's directly visible
read is outside its manifest, or when a live input has no owner.

The stage scan is deliberately bounded. It sees a stage's direct
environment references and calls to the readers listed in
`STAGE_ENV_READERS` and `STAGE_RESOURCE_READERS`; it does not follow a
helper's body. An unregistered helper's read is therefore invisible to
the stage manifest check. The global inventory and gap checks do not
depend on stage registration, but they apply only to the reads the
scanner recognizes: direct `env.NAME` property reads and literal
`env["NAME"]` keys. A computed key (`process.env[name]`,
`env[envModelKey(role)]`) is invisible to classification and to the
stage scan; `COMPUTED_ENV_ACCESS` enumerates every computed read, and
the contract test fails when one is not listed, when its count changes,
or when its prompt names are not covered by `PROMPT_INPUTS` (non-prompt
names must be covered by `NON_PROMPT_ENV`). The gap assertion requires
every input marked live (`frozen: false`) to have a `KNOWN_GAPS` entry
with an owner, whether or not a stage reader names it. The remaining
assumption is the classification itself: an input marked frozen must
really be captured before the freeze. If a helper reads it live, the
fix is to mark it live, which puts it under the gap assertion.

The inventory is the gap list for
[ADR-WORKFLOW-B-01](./adrs/ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md)
(which delegates the durable state contract and its gap list to this
document's clause C10). At the freeze
point the runner also records the values the contract names:
`lib/freeze.ts` writes a canonical input manifest and a canonical
resolved-configuration manifest, each content-addressed by its SHA-256,
reads each blob back, and posts the digest and verification result to
the receiver. An input named as a live gap appears in the manifest's
`live_gaps` list — it is recorded as live, not silently assumed frozen.
A failed upload or a digest mismatch is stored as an explicit missing
status. The freeze record never changes the review's prompts or posted
output.

### C11 — Immutable review attempt

Every pipeline execution is an **attempt**: one append-only row bound to
the digests it may resume. The three digests are

- **input** — the SHA-256 of the canonical input manifest with
  `captured_at` and execution-local measurements (the index build's
  elapsed milliseconds) removed (C10), so a later capture of the same
  inputs agrees;
- **configuration** — the same content address over the resolved
  configuration manifest;
- **code** — the PR head SHA, which is already an immutable address.

The runner acquires the newest attempt before its first stage. The
receiver answers one of three ways:

- **resume** — the newest attempt is running and all three digests match.
  The pod continues that attempt, so a killed pod resumes the same work.
- **create** — the newest attempt is terminal, so the pod starts the next
  attempt number.
- **refuse** — the newest attempt is running and a digest differs. The
  receiver marks that attempt `digest_mismatch` and the pod records the
  same failure on the run, executes no further stage, and exits.

Configuration and code are known before the first stage, so a change to
either refuses the pod before it does any work. The input digest cannot
exist until the scope sub-stage resolves the diff range and changed files,
so it is bound there. A mismatch at that point stops the walk: `scope` is
the last stage the pod runs.

A resumed pod does not always run `scope`: a prior pod may have passed it,
or a sub-stage retrigger may resume at `select` or later. In that case the
runner resolves the scope through the same memoized resolver and builds
the input manifest before honoring the skip, so the resumed attempt's
inputs are still compared. The digests are derived from the built
manifests before artifact recording, which means a missing or failed
freeze recording cannot leave an acquired attempt unbound. If an attempt
exists and no input digest can be established, the run refuses to
continue rather than becoming resumable under an unchecked input.

The attempt status vocabulary is closed — `running`, `passed`, `failed`,
`digest_mismatch` — and the transitions are explicit: `running` may
become any terminal status, a terminal status never moves again, and an
attempt that was refused stays refused. The receiver finishes the running
attempt when the runner reports the run's terminal status.

An unreachable or unconfigured store is **not** a refusal. The pod keeps
the behavior it had before this clause, including C4's fallback to the
status comment; only a refused attempt stops the pipeline.

#1006 adds the comparison half without changing that state machine. A new
attempt after a terminal one may name the source attempt whose frozen
inputs it reused, and the receiver snapshots a finished attempt's
findings before the next execution replaces them. When the source and
target input digests match, the runner records a per-finding report at
`POST /api/runs/{id}/attempts/{attempt}/comparison` naming both attempts'
input, configuration and code digests and provider/model values. Findings
are paired on the existing cross-run provenance identity, not the
positional per-run id; a different input digest, an unreadable snapshot,
or an unreachable receiver skips the report rather than guessing a pair.

## The conformance table

| Clause | What it promises                                                                                                                                                                                               | Implemented by     | Proved by                                                                                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1     | The stage lists are ordered and are the only source of order.                                                                                                                                                  | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                                                                                                                            |
| C2     | Every stage declares a gate, the gate is a read, and the gate matches its documented precondition.                                                                                                             | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                                                                                                                            |
| C3     | A retrigger re-runs the named stage and every stage after it.                                                                                                                                                  | BOOP-368, BOOP-369 | `apps/runner/src/lib/workflow.contract.test.ts`                                                                                                                            |
| C4     | Stage state survives a pod death; the status marker is a mirror.                                                                                                                                               | BOOP-370           | `apps/runner/src/lib/workflow_state.test.ts`, `apps/runner/src/index.test.ts`, `apps/receiver/internal/store/stage_state_test.go` (lands with BOOP-370)                    |
| C4a    | The durable stage state is the projection of an append-only event stream; a terminal outcome and a spent budget are never erased.                                                                              | #1005              | `apps/receiver/internal/store/attempts_test.go`, `apps/receiver/internal/store/stage_state_test.go`                                                                        |
| C5     | The retry budget survives a pod death.                                                                                                                                                                         | BOOP-373           | `apps/runner/src/lib/workflow.contract.test.ts`, `apps/runner/src/index.test.ts`                                                                                           |
| C6     | Each stage is observable on its own: state, artifacts, telemetry.                                                                                                                                              | BOOP-372           | `apps/runner/src/lib/artifacts.test.ts`, `apps/receiver/internal/webhook/stage_observable_test.go`                                                                         |
| C7     | A stage's completion is a verdict, and jev can evaluate it.                                                                                                                                                    | BOOP-371           | `apps/runner/src/lib/decisions.new.test.ts`                                                                                                                                |
| C8     | Full workflow failures stay rare: the closed set is small and fixed.                                                                                                                                           | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                                                                                                                            |
| C9     | The consoles show the stages, their status, and their artifacts.                                                                                                                                               | BOOP-374, BOOP-375 | `e2e-codecept/admin_test.js`, `e2e-codecept/tenant_pages_test.js`                                                                                                          |
| C10    | Every prompt/model/decision/budget input is inventoried, and every post-freeze stage names the live inputs it reads. The freeze boundary records canonical input/config manifests with read-back verification. | #1002, #1003       | `apps/runner/src/lib/prompt_inputs.test.ts`, `apps/runner/src/lib/freeze.test.ts`                                                                                          |
| C11    | A killed pod resumes the same attempt; a changed digest is recorded as `digest_mismatch` and the pod executes no further stage.                                                                                | #1005              | `apps/runner/src/lib/attempt.test.ts`, `apps/runner/src/index.test.ts`, `apps/receiver/internal/store/attempts_test.go`, `apps/receiver/internal/webhook/attempts_test.go` |

A clause whose proof has not landed yet names the ticket that lands it.
The proof column is not a promise that the file exists today.

## The machine-readable contract

The block below is the contract. The contract test parses it and
compares it with the code, so the document and the runner cannot drift
apart. Edit both in the same commit.

```json
{
  "contractVersion": 1,
  "failureModes": ["closed", "forward"],
  "freeze": {
    "ticket": "#1002",
    "stage": "scope",
    "manifestFile": "apps/runner/src/lib/prompt_inputs.ts",
    "proof": "apps/runner/src/lib/prompt_inputs.test.ts",
    "clause": "C10"
  },
  "preconditions": {
    "always": {
      "subject": null,
      "requires": []
    },
    "openrouter-key": {
      "subject": "providerApiKey",
      "requires": ["providerApiKey"]
    },
    "octokit": {
      "subject": "octokit",
      "requires": ["octokit"]
    },
    "review": {
      "subject": "state.review",
      "requires": ["review"]
    },
    "review-summary": {
      "subject": "state.review.summary",
      "requires": ["review", "reviewSummary"]
    },
    "ste-drift": {
      "subject": "steDriftCount",
      "requires": ["review", "steDriftCount"]
    }
  },
  "macroStages": [
    {
      "id": "handshake",
      "precondition": "always",
      "criterion": "No pre-condition. The stage reads the mounted secrets and mints the installation token.",
      "failureMode": "closed"
    },
    {
      "id": "fetch",
      "precondition": "octokit",
      "criterion": "state.octokit is set.",
      "failureMode": "closed"
    },
    {
      "id": "sniff",
      "precondition": "always",
      "criterion": "No pre-condition. The sub-stages inside carry the criteria.",
      "failureMode": "closed"
    },
    {
      "id": "summary",
      "precondition": "review-summary",
      "criterion": "state.review exists and state.review.summary is non-empty.",
      "failureMode": "closed"
    },
    {
      "id": "inlines",
      "precondition": "review-summary",
      "criterion": "state.review.summary exists, so there is something to post.",
      "failureMode": "closed"
    },
    {
      "id": "fix",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op when the auto_fix flag is off or the selection is empty.",
      "failureMode": "forward"
    },
    {
      "id": "cleanup",
      "precondition": "review-summary",
      "criterion": "state.review.summary exists, so there is something to clean up.",
      "failureMode": "closed"
    }
  ],
  "subStages": [
    {
      "id": "checkpoint",
      "precondition": "always",
      "criterion": "No pre-condition. The stage always runs; it decides whether the re-review may narrow to the delta.",
      "failureMode": "forward"
    },
    {
      "id": "context-gathering",
      "precondition": "always",
      "criterion": "No pre-condition. Gathers PR description, comments, and any linked GitHub issue before the freeze boundary; missing or unavailable issue degrades cleanly.",
      "failureMode": "forward"
    },
    {
      "id": "scope",
      "precondition": "always",
      "criterion": "No pre-condition. A base that cannot be established refuses the run; the review does not continue over a widened file set.",
      "failureMode": "closed"
    },
    {
      "id": "select",
      "precondition": "always",
      "criterion": "No pre-condition. A collector error leaves the selection unset and the review covers the whole scope.",
      "failureMode": "forward"
    },
    {
      "id": "repo-context",
      "precondition": "always",
      "criterion": "No pre-condition. A missing AGENTS.md or skill file is a no-op.",
      "failureMode": "forward"
    },
    {
      "id": "ci-artifact",
      "precondition": "always",
      "criterion": "No pre-condition. A missing or unreadable CI artifact is a no-op.",
      "failureMode": "forward"
    },
    {
      "id": "rules",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the language_rules flag is on; an unreadable rules directory leaves the language layer inert.",
      "failureMode": "forward"
    },
    {
      "id": "pr-narrative",
      "precondition": "openrouter-key",
      "criterion": "state.providerApiKey is set.",
      "failureMode": "forward"
    },
    {
      "id": "walkthrough",
      "precondition": "openrouter-key",
      "criterion": "state.providerApiKey is set.",
      "failureMode": "forward"
    },
    {
      "id": "code-graph",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the code_graph flag is on and the index exists.",
      "failureMode": "forward"
    },
    {
      "id": "learnings",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the learnings flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "mined-rules",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the mined_rules flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "risk-areas",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the risk_areas flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "prior-adjudications",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op on a first review without a local run index; a failed lookup degrades to no prior context.",
      "failureMode": "forward"
    },
    {
      "id": "survey",
      "precondition": "openrouter-key",
      "criterion": "state.providerApiKey is set.",
      "failureMode": "forward"
    },
    {
      "id": "assignment",
      "precondition": "always",
      "criterion": "No pre-condition. A failed request leaves every contract with its always-on concern bundle.",
      "failureMode": "forward"
    },
    {
      "id": "plan",
      "precondition": "always",
      "criterion": "No pre-condition. A plan that leaves a changed range unassigned is rejected, and the review falls back to the chunk partition and the skill dispatch.",
      "failureMode": "forward"
    },
    {
      "id": "packet-dispatch",
      "precondition": "always",
      "criterion": "No pre-condition. A packet that cannot be parsed leaves one less contribution and an explicit reason.",
      "failureMode": "forward"
    },
    {
      "id": "orchestrator",
      "precondition": "always",
      "criterion": "No pre-condition. A failed adjudication keeps every finding.",
      "failureMode": "forward"
    },
    {
      "id": "gather",
      "precondition": "always",
      "criterion": "No pre-condition. The stage de-duplicates the findings in place.",
      "failureMode": "closed"
    },
    {
      "id": "obligations",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the obligations flag is on; a failed scan leaves the review exactly as it was.",
      "failureMode": "forward"
    },
    {
      "id": "static-analysis",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a silent no-op when there are no changed files or the toolchain is absent.",
      "failureMode": "forward"
    },
    {
      "id": "kill-filter",
      "precondition": "always",
      "criterion": "No pre-condition. The stage drops findings mechanically and records the rejections.",
      "failureMode": "forward"
    },
    {
      "id": "pre-existing-gate",
      "precondition": "always",
      "criterion": "No pre-condition. The gate stamps a finding whose flagged code is present at the base commit and leaves the stamped finding a kept finding; the summary stage demotes its presentation. Fail-soft: a failed read leaves the finding untouched.",
      "failureMode": "forward"
    },
    {
      "id": "prior-findings",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op on a first review.",
      "failureMode": "forward"
    },
    {
      "id": "relevance-provenance",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the relevance_provenance flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "meta-review",
      "precondition": "always",
      "criterion": "No pre-condition. The bounded challenge loop is fail-forward.",
      "failureMode": "forward"
    },
    {
      "id": "adversary",
      "precondition": "always",
      "criterion": "No pre-condition. The pass is fail-open: a failed request keeps every finding.",
      "failureMode": "forward"
    },
    {
      "id": "adversary-traps",
      "precondition": "always",
      "criterion": "No pre-condition. The generation pass is fail-open: a failed call, an unusable answer, or a disabled switch generates nothing.",
      "failureMode": "forward"
    },
    {
      "id": "narrate",
      "precondition": "always",
      "criterion": "No pre-condition. A narrator-side failure synthesizes a partial-failure review.",
      "failureMode": "forward"
    },
    {
      "id": "ste-lint-mechanical",
      "precondition": "review",
      "criterion": "state.review exists.",
      "failureMode": "forward"
    },
    {
      "id": "ste-lint-polisher",
      "precondition": "ste-drift",
      "criterion": "state.review exists and the mechanical pass recorded state.steDriftCount.",
      "failureMode": "forward"
    },
    {
      "id": "reflection",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the learnings flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "mined-rules-miner",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the mined_rules flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "record-provenance",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the relevance_provenance flag is on.",
      "failureMode": "forward"
    },
    {
      "id": "record-risk-areas",
      "precondition": "always",
      "criterion": "No pre-condition. The stage is a no-op unless the risk_areas flag is on.",
      "failureMode": "forward"
    }
  ],
  "clauses": [
    { "id": "C1", "title": "Ordered stages", "tickets": ["BOOP-367"] },
    { "id": "C2", "title": "Criteria gates", "tickets": ["BOOP-367"] },
    {
      "id": "C3",
      "title": "Retrigger cascade",
      "tickets": ["BOOP-368", "BOOP-369"]
    },
    { "id": "C4", "title": "Durable stage state", "tickets": ["BOOP-370"] },
    { "id": "C5", "title": "Durable retry budget", "tickets": ["BOOP-373"] },
    { "id": "C6", "title": "Stage observability", "tickets": ["BOOP-372"] },
    { "id": "C7", "title": "Verdict evaluation", "tickets": ["BOOP-371"] },
    { "id": "C8", "title": "The failure budget", "tickets": ["BOOP-367"] },
    {
      "id": "C9",
      "title": "Stage visualization",
      "tickets": ["BOOP-374", "BOOP-375"]
    },
    {
      "id": "C10",
      "title": "Frozen prompt inputs",
      "tickets": ["#1002"]
    },
    {
      "id": "C11",
      "title": "Immutable review attempt",
      "tickets": ["#1005"]
    }
  ]
}
```

## See also

- [workflow-engine.md](./workflow-engine.md) — why the runner is a stateful
  Job chain, and how the state used to live.
- [runner.md](./runner.md) — the runner's surfaces and configuration.
- [receiver.md](./receiver.md) — the receiver's API and store.
- [agents/change-discipline.md](./agents/change-discipline.md) — the
  validation matrix every change in this contract must satisfy.
