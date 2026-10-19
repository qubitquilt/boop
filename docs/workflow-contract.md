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
   `checkpoint` … `record-risk-areas` chain.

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

The gate table is part of the contract. A stage with no criterion is
legal only when the stage is fail-forward (see C8) and its own body
short-circuits; the table says which case each stage is.

### C3 — Retrigger cascade

A retrigger names one stage and asks for it to run again. The
contract:

- Retriggering stage **S** re-runs **S and every stage after S** in the
  same list.
- Stages **before S** keep their passed state and do not run again.
- Retriggering a stage that has not passed yet is a no-op: there is
  nothing to retrigger.
- Retriggering the last stage in a list re-runs only that stage.
- A macro retrigger and a sub-stage retrigger are separate requests.
  Retriggering the sub-stage `classify` re-runs `classify` and the
  sub-stages after it, and does **not** re-run the macro stages.
  Retriggering the macro stage `sniff` re-runs `sniff` and the macro
  stages after it.

The cascade is _downstream only_, and that is what keeps the cost
bounded. A retrigger of `summary` re-posts the summary, the inlines,
the fix pass, and the cleanup — it does not pay for the review again.
A retrigger of `sniff` does pay for the review again, which is what the
requester asked for.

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

### C5 — Durable retry budget

A stage's retry budget is bounded: three attempts by default, with
exponential backoff. The attempt count lives in the durable store next
to the stage state, so a pod death between two attempts does not reset
the budget. A stage that already spent its whole budget fails closed
without retrying again.

The budget is per stage and per run. A retrigger starts a fresh budget
for the stages it re-runs, because a retrigger is a new request.

### C6 — Stage observability

Every stage is an observable entity. For a given run, the operator can
read, independently and together:

- the stage's status and timing,
- the artifacts the stage produced (prompt, response, diff, summary,
  logs),
- the telemetry the stage spent,
- the metadata the stage recorded.

The stage row carries the link to the artifacts; the artifacts carry
the stage they belong to. Telemetry that belongs to a stage is scoped
to that stage instead of being only an aggregate for the run.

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
`inlines`, `cleanup` at the macro level, and `gather` at the sub level.
Everything else forwards. The table at the end of this document is the
authority, and the contract test fails when a stage's mode changes
without the document changing.

## The conformance table

| Clause | What it promises                                                     | Implemented by     | Proved by                                                          |
| ------ | -------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------ |
| C1     | The stage lists are ordered and are the only source of order.        | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                    |
| C2     | Every stage declares a gate, and the gate is a read.                 | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                    |
| C3     | A retrigger re-runs the named stage and every stage after it.        | BOOP-368, BOOP-369 | `apps/runner/src/lib/workflow.test.ts`                             |
| C4     | Stage state survives a pod death; the status marker is a mirror.     | BOOP-370           | `apps/runner/src/lib/workflow_state.test.ts`, receiver store tests |
| C5     | The retry budget survives a pod death.                               | BOOP-373           | `apps/runner/src/lib/workflow_retry.test.ts`                       |
| C6     | Each stage is observable on its own: state, artifacts, telemetry.    | BOOP-372           | receiver store tests, `apps/runner/src/lib/artifacts.test.ts`      |
| C7     | A stage's completion is a verdict, and jev can evaluate it.          | BOOP-371           | `apps/runner/src/lib/decisions.new.test.ts`                        |
| C8     | Full workflow failures stay rare: the closed set is small and fixed. | BOOP-367           | `apps/runner/src/lib/workflow.contract.test.ts`                    |
| C9     | The consoles show the stages, their status, and their artifacts.     | BOOP-374, BOOP-375 | web-admin and web-tenant tests                                     |

## The machine-readable contract

The block below is the contract. The contract test parses it and
compares it with the code, so the document and the runner cannot drift
apart. Edit both in the same commit.

```json
{
  "contractVersion": 1,
  "failureModes": ["closed", "forward"],
  "macroStages": [
    {
      "id": "handshake",
      "criterion": "The App private key and the OpenRouter API key are readable, and an installation token was minted.",
      "failure": "closed"
    },
    {
      "id": "fetch",
      "criterion": "state.octokit is set, and the PR is cloned at the head SHA.",
      "failure": "closed"
    },
    {
      "id": "sniff",
      "criterion": "No pre-condition. The sub-stages inside carry the criteria; the stage fails when the sub-workflow throws.",
      "failure": "closed"
    },
    {
      "id": "summary",
      "criterion": "state.review exists and state.review.summary is non-empty.",
      "failure": "closed"
    },
    {
      "id": "inlines",
      "criterion": "state.review.summary exists, so there is something to post.",
      "failure": "closed"
    },
    {
      "id": "fix",
      "criterion": "No pre-condition. The stage is a no-op when the auto_fix flag is off or the selection is empty.",
      "failure": "forward"
    },
    {
      "id": "cleanup",
      "criterion": "state.review.summary exists, so there is something to clean up.",
      "failure": "closed"
    }
  ],
  "subStages": [
    {
      "id": "checkpoint",
      "criterion": "No pre-condition. The stage always runs; it decides whether the re-review may narrow to the delta.",
      "failure": "forward"
    },
    {
      "id": "select",
      "criterion": "No pre-condition. A collector error leaves the selection unset and the review covers the whole diff.",
      "failure": "forward"
    },
    {
      "id": "repo-context",
      "criterion": "No pre-condition. A missing AGENTS.md or skill file is a no-op.",
      "failure": "forward"
    },
    {
      "id": "ci-artifact",
      "criterion": "No pre-condition. A missing or unreadable CI artifact is a no-op.",
      "failure": "forward"
    },
    {
      "id": "pr-narrative",
      "criterion": "state.openrouterApiKey is set.",
      "failure": "forward"
    },
    {
      "id": "walkthrough",
      "criterion": "state.openrouterApiKey is set.",
      "failure": "forward"
    },
    {
      "id": "code-graph",
      "criterion": "No pre-condition. The stage is a no-op unless the code_graph flag is on and the index exists.",
      "failure": "forward"
    },
    {
      "id": "learnings",
      "criterion": "No pre-condition. The stage is a no-op unless the learnings flag is on.",
      "failure": "forward"
    },
    {
      "id": "mined-rules",
      "criterion": "No pre-condition. The stage is a no-op unless the mined_rules flag is on.",
      "failure": "forward"
    },
    {
      "id": "risk-areas",
      "criterion": "No pre-condition. The stage is a no-op unless the risk_areas flag is on.",
      "failure": "forward"
    },
    {
      "id": "classify",
      "criterion": "state.openrouterApiKey is set.",
      "failure": "forward"
    },
    {
      "id": "dispatch",
      "criterion": "No pre-condition. A single expert failure is recorded in state.failedExperts and the surviving findings continue.",
      "failure": "forward"
    },
    {
      "id": "gather",
      "criterion": "No pre-condition. The stage de-duplicates the findings in place.",
      "failure": "closed"
    },
    {
      "id": "kill-filter",
      "criterion": "No pre-condition. The stage drops findings mechanically and records the rejections.",
      "failure": "forward"
    },
    {
      "id": "prior-findings",
      "criterion": "No pre-condition. The stage is a no-op on a first review.",
      "failure": "forward"
    },
    {
      "id": "relevance-provenance",
      "criterion": "No pre-condition. The stage is a no-op unless the relevance_provenance flag is on.",
      "failure": "forward"
    },
    {
      "id": "meta-review",
      "criterion": "No pre-condition. The bounded challenge loop is fail-forward.",
      "failure": "forward"
    },
    {
      "id": "adversary",
      "criterion": "No pre-condition. The pass is fail-open: a failed request keeps every finding.",
      "failure": "forward"
    },
    {
      "id": "narrate",
      "criterion": "No pre-condition. A narrator-side failure synthesizes a partial-failure review.",
      "failure": "forward"
    },
    {
      "id": "ste-lint-mechanical",
      "criterion": "state.review exists.",
      "failure": "forward"
    },
    {
      "id": "ste-lint-polisher",
      "criterion": "state.review exists and the mechanical pass recorded state.steDriftCount.",
      "failure": "forward"
    },
    {
      "id": "reflection",
      "criterion": "No pre-condition. The stage is a no-op unless the learnings flag is on.",
      "failure": "forward"
    },
    {
      "id": "mined-rules-miner",
      "criterion": "No pre-condition. The stage is a no-op unless the mined_rules flag is on.",
      "failure": "forward"
    },
    {
      "id": "record-provenance",
      "criterion": "No pre-condition. The stage is a no-op unless the relevance_provenance flag is on.",
      "failure": "forward"
    },
    {
      "id": "record-risk-areas",
      "criterion": "No pre-condition. The stage is a no-op unless the risk_areas flag is on.",
      "failure": "forward"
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
