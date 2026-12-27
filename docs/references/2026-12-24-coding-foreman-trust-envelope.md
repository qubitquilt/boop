# Coding foreman trust envelope

> Settled 2026-12-24 in the #1084 decision round. This record closes
> the merge-authority open items in
> [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
> §8 ("Still open: the merge token's scope, and what happens when
> branch protection rejects the merge") and supersedes the conflicting
> sentence in §5 of the same document ("merge authority stays a human
> decision until a separate ruling", line 287). The §8 text, which
> records the factory brief's ruling that the coding foreman merges
> the PRs that met the acceptance criteria, is the ruling this record
> implements; §5's sentence is superseded by it. It is the trust
> envelope ticket #1084 requires before any coding-foreman code, and
> it complements the coding profile's envelope in
> `2026-12-24-coding-trust-envelope.md` (the #1083 record), whose
> branch policy, cost cap, and token narrowing it builds on without
> changing.

## Decisions

### 1. Merge authority: the foreman merges autonomously at acceptance

The coding foreman merges a pull request when the acceptance gates in
decision 4 pass, in the foreman run, with no per-pull-request human
approval. The human approval in this design happens once, on the plan
(decision 3); merges then proceed on the strength of that approval
plus the mechanical gates.

The foreman profile's per-Job token is narrowed from the existing
platform App ceiling, scoped to the one repository, carrying
`contents: write` and `pull_requests: write` — the same narrowing
mechanism the coding profile uses, with the write permissions the
merge needs added. No GitHub App edit and no second App.

Merge method — proposed, not explicitly decided in the decision
round: a direct merge call with the merge-commit method, no admin
bypass, and only while the pull request's head is still the head the
review verdict was given on. No merge call exists in the repository
today to follow; the precedent for the call shape is the coding
runner's pull-request creation, a direct REST call made with the
per-Job token. No admin bypass is part of the proposal because
decision 2 needs branch protection to be able to refuse.

### 2. Branch-protection refusal: halt the plan, name the outcome

When branch protection refuses a merge the pull request passed, the
outcome is `merge_refused_by_branch_protection`: a named, distinct
outcome the tenant sees, not a generic run failure. The snake-case
refusal code follows the repository's existing refusal vocabulary
(the coding branch guard's `branch_refused`, the dispatch refusal
codes). The plan halts: it takes the new `halted` value in the plan
lifecycle vocabulary, no further coders are dispatched under it, and
pull requests already opened are not merged under it. There is no
automatic retry; unhalting is a tenant action, not a timer.

### 3. Approval gates: the tenant approves the plan before dispatch

The tenant approves the grouped plan once — after the planning
runner has persisted it and before the foreman dispatches any coder.
Coders then dispatch, and merges proceed, without per-item or
per-pull-request questions. The approval is the human gate that
replaces the per-pull-request human merge gate decision 1 removes
for foreman-produced work.

Recording design intent: approval is a persisted, receiver-side plan
lifecycle transition — the plan moves from `ready` to an approved
state (a new additive value in the closed plan-status vocabulary),
recorded with the approving actor, the time, and an audit event.
Coder dispatch checks the transition and refuses fail-closed when it
is absent, the same shape as the theme-confirmation transition
(`proposed` to `confirmed`, tenant-authored, sentinel-refused when
the state does not allow it) and the plan-item theme guard the
receiver already enforces. The exact schema is settled at
implementation time; the decided property is that no approval, no
dispatch.

### 4. Acceptance: review verdict and goal thresholds, both; merge record built here

A merge happens only when both gates pass:

- the review verdict for the pull request's current head is `met` —
  the two-dimension verdict (ticket-completion and code-correctness)
  the review runner persists per run under the review profile with
  its own read-only token; and
- the goal's acceptance criteria meet their thresholds — each
  criterion's dimension satisfied, at or above the tenant-set
  threshold, by that verdict's dimension scores.

The evaluation point is the foreman's merge-assessment stage, reading
the persisted verdict and the goal criteria back from the receiver.
Either gate short means no merge: the foreman iterates by
dispatching coders at the review feedback instead.

#1084 builds the receiver half of BOOP-556, the acceptance result
and merge record: a durable record per merge attempt carrying the
pull request coordinates, the reviewed head, the verdict and goal it
was judged against, the foreman run that acted, the outcome
(including decision 2's named outcome), and the time. The console
half — presenting that record to the tenant — stays with BOOP-556's
console scope.

## Proposal, not a decision: the completion-loop architecture

This section is a proposal for the lead to confirm or route. No
implementation starts on it until it is confirmed.

The foreman's loop — dispatch coders, receive completions, iterate
on review feedback, merge — cannot live inside one runner Job: the
plan is days long, a Job's token lives minutes, and a pod death must
lose nothing. The durable position has to sit on the receiver side,
with stage logic in the foreman runner; that is the split the
repository already adopted, and the receiver's dispatch workflow
already parks durably on a completion topic between checkpointed
steps.

Two shapes can hold that position:

- **Receiver-side foreman workflow (recommended).** A durable
  receiver workflow owns the sequencing — which items are dispatched,
  what it is waiting on — and invokes foreman runner Jobs one stage
  slice at a time (confirm context, dispatch coders, assess, merge),
  woken by durable signals fed from the coding-result, verdict, and
  approval records. Ordering and deduplication live in one
  checkpointed workflow. The cost is new receiver workflow code and
  wiring a dispatch executor that today launches nothing.
- **Re-dispatch the foreman per event.** Each durable completion,
  verdict, or approval re-invokes a fresh foreman Job that re-reads
  plan state from the receiver and takes the next step, mirroring
  how planning already dispatches the foreman downstream. Stage
  logic stays wholly in the runner, but deduplication and ordering
  (a verdict landing before its coding-result, a duplicate signal)
  move into event routing and read-check-dispatch sequences spread
  across the plan state.

Recommendation: the receiver-side foreman workflow. The ticket's
durability requirement is about the plan's position in time, and the
repository's adopted split puts exactly that position in receiver
workflow state; per-event re-dispatch makes every consumer of the
signals re-derive the position and race the others to act on it.

## Consequences for #1084

- A `coding-foreman` profile row seeded by migration (numbered after
  the coding profile's, once #1083 has landed), token narrowed as in
  decision 1, holding `workflow:dispatch` scope so the foreman can
  dispatch coders through the dispatch path. The foreman never
  builds a coding Job itself.
- A `coding-foreman` workflow definition whose goal carries the
  machine-checkable enough-context criterion: a persisted plan whose
  items name confirmed themes, branches, scopes, and definitions of
  done, and whose approval transition (decision 3) is recorded. No
  confirmed context, no dispatch.
- Foreman stages that group the approved plan by theme, dispatch one
  coding runner per plan item, receive completions, assess against
  decision 4's two gates, and then merge, iterate on review
  feedback, or halt with decision 2's outcome.
- Receiver additions: the approval transition and its dispatch-time
  check, the `halted` plan status, the BOOP-556 merge record, and
  the completion wiring the confirmed loop architecture requires.
  Per-plan coding cost accounting and its dispatch-time cap stay
  #1083's, unchanged.

## References

- #1084 — the coding foreman ticket, whose exit criterion requires
  this record.
- [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
  §5 (the superseded sentence, line 287) and §8 (the brief's ruling
  and the open items this record settles).
- `2026-12-24-coding-trust-envelope.md` — the coding profile's
  envelope (#1083): branch policy, per-plan cost cap, token
  narrowing, and the 3300s deadline this record's stages inherit.
- [`2026-11-16-console-architecture.md`](./2026-11-16-console-architecture.md)
  §10.3 — BOOP-556, the acceptance result and merge record, whose
  receiver half decision 4 assigns to #1084.
- [ADR-WORKFLOW-B-03](../adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md)
  — runner profiles on one image, under which the foreman profile
  is narrowed.
