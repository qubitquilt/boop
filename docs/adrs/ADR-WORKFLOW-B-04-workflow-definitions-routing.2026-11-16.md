## Status

- `Proposed`: the schema and routing shape below is the engineering
  recommendation. The **split in decision 2 is settled by the maintainer on
  2026-11-16** (the runner interprets the stages). The remaining open
  questions are listed at the end. Settling them gates the Phase 1d tickets
  (BOOP-533, BOOP-534, BOOP-535).
- **Amended 2026-11-17**, after BOOP-552 settled open question 4 (the
  tenant's threshold bounds) and BOOP-535 landed the schema itself. The
  amendments are marked below.

---

## Context

The orchestration substrate is settled (`ADR-WORKFLOW-B-02`): DBOS runs
workflow instances in the receiver, and runner Jobs stay the execution unit.
What DBOS deliberately does not provide is the **n8n-like layer** the factory
vision needs:

- workflow definitions as versioned data, not compiled Go or TypeScript paths;
- a goal with machine-checkable exit criteria, so a review is judged against
  a target instead of a mood;
- per-stage exit criteria evaluated through the Decisions API (Jev:
  `noul`, `choice`, `score`), with a default confidence threshold;
- checkpoints and rewind-to-checkpoint on failure, with a durable retry
  budget per stage;
- an event router that maps external events (GitHub webhooks today; Linear
  or other sources later) to a workflow and a runner profile.

The original brief for the factory is runner-centric: _"Runners are pre-built
images with customizations and enablements specific to their function.
Workflows are the consumables for each runner. Runner follows a schema that
connects to workflows."_ The engine that walks a workflow's stages therefore
belongs with the runner that consumes it.

Today the review pipeline's stages are two ordered TypeScript arrays in
`apps/runner/src/lib/workflow.ts`, gated by the contract in
`docs/workflow-contract.md`. That contract stays: it governs the runner's
internal sub-stages. This ADR governs the layer above them.

---

## Decision

### 1. Definitions are versioned data in the repo

A workflow definition is a YAML document under `workflows/` at the repository
root, validated by a contract test, and digest-frozen into every instance.

```yaml
workflow: pr-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
  criteria:
    - dimension: ticket-completion
      noul: "Does the change deliver what the ticket asked for?"
      threshold: 0.8
    - dimension: code-correctness
      noul: "Is the change correct and safe?"
      threshold: 0.8
checkpoints: [frozen-inputs, context-gathering]
stages:
  - id: context-gathering
    outcome:
      - noul: "Is the PR description in the agent context?"
        threshold: 0.8
      - noul: "Are the PR comments in the agent context?"
        threshold: 0.8
      - noul: "Is the Github Issue or Linear ticket in the agent context?"
        threshold: 0.8
    retry: { attempts: 3, backoff: exponential }
    rewind_to: frozen-inputs
    deliverable: populated-context-state
```

One file, two readers, with a clean split of the fields:

- **The receiver reads the workflow-level fields**: `workflow`, `version`,
  `runner_profile`, `entry`, `deadline`, the goal's `deliverable`, and the
  cross-workflow dispatch entries.
- **The runner reads the stage-level fields**: the stage list, each stage's
  `outcome` criteria, `retry`, `rewind_to`, and `deliverable`.

The digest rides both sides. The receiver computes it, passes it to the Job
as `BOOP_WORKFLOW_DIGEST`, and the runner verifies the digest of the bytes it
received against it and refuses to run on a mismatch. One copy in flight, one
digest, both sides verified.

Semantics pinned here:

- **Criteria evaluate deterministically first, Jev second.** This is the `C7`
  pattern already in the runner: the local verdict is the default; Jev
  overrides when the switch is on. A definition may pin a criterion as
  deterministic-only.
- **Thresholds default to 0.8.** This is the **definition** default this ADR
  proposes; it is not a default the runner already applies. The runner's
  `DECISION_POLICY` table holds a per-decision bar (0.5 for a verdict or an
  expert severity, 0.6 for evidence and an external claim, 0.7 for the
  adversary) and no general value at all, so the definition default is a new
  entry rather than a read of the existing table. It lands with the criterion
  vocabulary (`BOOP-552`), which is also where the floor and the ceiling
  live, and it will be recorded in the runner's threshold table so a
  definition author can read it in one place. A definition may override per
  criterion or per workflow. Tenant config may override within bounds.
- **A `noul` threshold applies to the noul value itself** (a noul answer
  carries no separate confidence field, per the runner's decisions policy).
- **Failure rewinds to the named checkpoint**, not to the stage start. The
  retry budget is per stage and durable across pod death; exhausting it halts
  the stage and reports it.
- **Every stage and the workflow declare a deliverable**, a machine-checkable
  kind the next stage or the parent workflow consumes.
- **Deadline halts a parked instance** and notifies.

### 2. The runner interprets the stages; the receiver holds the workflow's position in time

This is the split, settled 2026-11-16.

**The runner interprets a definition's stages.** It receives the definition,
walks the stage list, evaluates each stage's exit criteria with the decisions
client it already carries, applies the threshold, and on a failure rewinds to
the named checkpoint and spends that stage's retry budget. Its existing
attempt model and `run_stage_state` are what make the stages durable and
restartable, which is the mechanism the brief asks for: _"Workflow stages
should be durable and restartable"_ and _"Retries should be baked into the
schema as well, with logical fallbacks, so that a stage can fail N times
before the workflow is halted."_

**The receiver's DBOS workflow stays thin.** It submits the Job, parks on
`Recv` for the terminal POST, reconciles, and projects. It never evaluates a
criterion, and it never learns what a stage means.

The seam, in one rule:

- **Per-stage state is the runner's.** The stage list, the exit criteria, the
  threshold, the per-stage retry budget, the rewind target, the attempt, the
  stage state, the verdict.
- **Per-workflow state is the receiver's.** Which definition the instance
  runs, the parked state and what it waits on, the workflow-level retry
  budget and halt, the child workflows and the signals between them, the
  event log, the routing table, the projection.

The workflow's durable wait, its queue, its run-once guarantee and its fork
stay in the receiver's DBOS workflow. A run-once workflow whose stages are
interpreted by the runner is still one workflow instance.

**Why.** The receiver has no decisions client and should not acquire one.
The criteria are judgements about work the runner did, so they are judged
where the work and the decisions client are. Putting the interpreter in the
receiver creates two engines, the receiver's stage walk and the runner's,
with two places where a stage is defined and two places where criteria are
judged. The earlier draft of this ADR put the interpreter in the receiver and
its own risk note said so.

**The one place the receiver holds a stage-shaped thing.** A runner can be
parked waiting for a child workflow it dispatched. That park is
workflow-level state, so the receiver holds it. The foreman's multi-day plan
is the hard case: the plan cannot live in a Job or a pod death loses it, so
the foreman reports its plan back to the receiver the way the runner already
reports stage state, and the receiver stores it durably against the run.

### 3. Routing is a table, defaults mirror today's switch

| Field       | Meaning                                                     |
| ----------- | ----------------------------------------------------------- |
| `event`     | GitHub event plus action filter (`pull_request:opened`)     |
| `predicate` | optional extra conditions (request grammar, bot authorship) |
| `workflow`  | definition id and version pin                               |
| `profile`   | runner profile (`ADR-WORKFLOW-B-03`)                        |
| `enabled`   | flag and tenant override                                    |

The receiver's current hardcoded event switch becomes the default table,
generated so the two cannot drift (contract test). Tenant config may
override thresholds and enablements within bounds; platform-admin config
owns the platform table. Webhook ingress, HMAC, delivery dedupe, and the
`prs` upsert stay where they are.

### 4. Cross-workflow dispatch is explicit in definitions

A stage may dispatch a child workflow (`dispatch: {workflow: triage,
payload: ...}`) or emit to a waiting parent (`signal: {topic, payload}`).
DBOS child workflows and `Send`/`Recv` carry the mechanics; the definition
carries the intent. Parent-child links land in the instance rows so lineage
is queryable.

### 5. The tenant's threshold bounds (settled 2026-11-17)

**The dimension is platform-fixed and the list is closed.** A criterion has
two halves: the question the tenant writes, and the dimension behind it that
the engine evaluates. The dimension is what the engine reads and what a met
answer means, so a dimension nobody can define an evaluation contract for
is a dimension the engine cannot judge. The list lives in the runner
(`apps/runner/src/lib/decisions/criteria.ts`), every dimension on it carries
its contract, and the console-side mirror of the list is the styleguide's
dimension table. A contract test
(`apps/runner/src/lib/decisions/criteria.test.ts`) checks the two lists
against each other. The API's enum lands with the criterion's API shape
(BOOP-551), and the same test checks it against the list when it does.

The dimensions are `ticket-completion`, `code-correctness`, `change-clarity`,
`context-readiness`, `review-coverage` and `finding-severity`.

**The threshold is the tenant's, inside bounds.** A tenant may set a
criterion's threshold between **0.5** and **0.95**. A criterion that
carries no threshold of its own inherits **0.8**. The bounds live in the
runner's threshold table (`apps/runner/src/lib/decisions/policy.ts`), beside
the per-decision bars they come from:

- the floor is the runner's own lowest bar. The per-decision thresholds
  start at 0.5, and a criterion gate below that would accept more than it
  rejects.
- the ceiling is 0.95 because a gate at 0.99 never fires on a real answer,
  and a gate that never fires is not a gate: it is a criterion that reports
  itself as unmet forever.
- the default sits between them, and it is the value a criterion with no
  threshold of its own inherits.

The bounds are enforced where a definition is read: the definition schema
(`apps/runner/src/lib/definition.schema.ts`) reads the floor and the
ceiling from the threshold table and refuses a threshold outside them, so a
definition cannot carry one.

**A criterion list holds one criterion per dimension.** The dimension is
the criterion's identity, so a list that carried one twice would give two
criteria the same key and the same test id in the console. The definition
schema refuses such a list at the input boundary, and the console's
acceptance strip numbers a repeated dimension so that a caller which
bypasses the schema still gets rows that do not collide.

**What the tenant may not change.** The dimension, the stage structure, and
the wording of a platform-owned criterion. A criterion the platform owns is
the platform's to word; a tenant-owned one is the tenant's to reword. The
API carries the two shapes apart: `Criterion` is the platform's, and
`CriterionOverride` is the tenant's (the question and the threshold, inside
the bounds). Those two shapes land with the goal endpoints that carry them
(BOOP-551); the spec's own rule is that a component nothing references is
dead weight, so a shape ahead of its endpoint does not ship.

**What a tenant may change beyond the threshold.** The question of a
tenant-owned criterion. The enablements are not settled here: they are a
tenant-config question (the same table the feature flags live in), and they
are not part of the criterion's shape.

---

## Options considered

| Option                                             | Verdict                                                                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Definitions as repo YAML, runner interprets them   | **Recommended**: reviewable, ArgoCD-synced, digest-frozen, one engine                                                             |
| Definitions as repo YAML, receiver interprets them | Rejected: a second engine beside the runner's stage walk, and the receiver would need a decisions client it has no reason to have |
| DB-edited definitions (admin console)              | Rejected for Phase 2: behavior leaves the repo; rollback becomes data surgery                                                     |
| Code-defined workflows per runner type             | Rejected: loses the n8n-like schema and the goal layer                                                                            |
| Reuse kagent Agent/AgentTemplate resources         | Rejected: brings the control plane this repo already declined                                                                     |

---

## Consequences

### Positive

- One engine. The runner's stage walk becomes a generic interpreter over
  data, so a new workflow is a YAML file and not a new code path.
- The review pipeline's goal becomes versioned data, and the acceptance
  levels the author is held to are machine criteria rather than a judgment
  call.
- New runners (triage, planning, coding, foreman, learning) are new
  definitions and profiles, not new engine code.
- The receiver stays a dispatcher. It does not learn what "code correctness"
  means.
- Retries, rewind, thresholds and deadlines come from the definition, with
  DBOS providing durability for the workflow around it.

### Negative and trade-offs

- **The runner carries more responsibility.** It now interprets a schema, not
  just a compiled list. A malformed definition reaching a Job is a runner
  failure, which is why the digest is verified before the runner starts.
- **Two schema readers, one file.** The receiver and the runner both read a
  definition, and the split of fields between them is a convention, not a
  type. The contract test drives shared fixtures through both readers, so a
  field the two sides read differently fails the test instead of reading
  silently. What shared fixtures cannot catch is a field one reader ignores
  outright, because an ignored field is indistinguishable from an absent
  one. Closing that means each reader rejecting a field it does not own, and
  the two readers cannot do that while they are written in two languages.
  Until one of them does, a field added to the wrong side stays a silent
  no-op, and the digest proves only that both sides received the same
  bytes.
- **Definitions freeze at instance start.** A definition change does not
  touch in-flight instances; the fork path from `ADR-WORKFLOW-B-02` is how
  they migrate.
- **Thresholds in version control are calibration knobs.** Retuning them is
  a code change, which is the point, but threshold experiments need a
  release.
- **Event predicates are a small expression surface.** Scope it to
  comparison and membership on the delivery payload; anything richer becomes
  Go code in the router, not YAML.
- **The runner's existing 32 sub-stages have to be expressed as a
  definition.** `REVIEW_SUB_STAGES` in `apps/runner/src/lib/workflow.ts`
  holds 32 entries today, grouped under 16 status stages. That is a parity
  exercise with a real risk of the two
  engines drifting during the migration.

---

## Affected threads and tickets

| Thread | Tickets                                                                        | How this decision affects it                                                                                                                                        |
| ------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B      | Phase 1 set (see `docs/references/2026-11-16-orchestration-plan.md`), BOOP-520 | Substrate, ingress, review workflow, completion bridge, versioning runbook, projection, secrets                                                                     |
| B      | BOOP-533, BOOP-534, BOOP-535                                                   | The definition schema, the runner-side interpreter, and the PR Review definition with its two acceptance levels                                                     |
| B      | BOOP-367–375                                                                   | Retrigger and stage observability move to DBOS fork and system tables; the stage contract in `docs/workflow-contract.md` still governs the runner's internal stages |
| A      | BOO-331                                                                        | Coding and planning cost controls must map to queue rate limits and worker concurrency                                                                              |

---

## Open questions

1. **How does the definition reach the Job?** The contract is fixed (the
   receiver passes the bytes and the digest, the runner verifies). The
   mechanism is not: a per-Job ConfigMap, like the tenant BYOK and provider
   Secrets, or a static ConfigMap mounted like `runner-config`. The per-Job
   route is safer because it cannot lag the receiver's copy.
2. **Where does the ticket come from?** The brief's example gathers "the
   Github Issue/Linear ticket" into the agent context, and the acceptance
   levels include ticket completion. GitHub's linked issue is available
   today; Linear is later. The ticket reference and its text need a home in
   the frozen inputs.
3. **Are the two acceptance levels goal criteria or stages?** They are
   modelled here as two goal criteria on one run, so the tenant sees one
   review with one verdict carrying two components. Two stages would give two
   verdicts inside one run, which is a stricter reading of "two parts".
4. **Tenant threshold bounds.** Settled on 2026-11-17 (BOOP-552), with the
   amendment in decision 5 below. What a tenant may override is a
   criterion's question and its threshold; what stays platform-fixed is the
   dimension, the stage structure and the wording of a platform-owned
   criterion.

---

## References

- `docs/adrs/ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16.md`:
  the substrate, boundaries, state split.
- `docs/adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md`:
  runner packaging, which is decided separately.
- `docs/adrs/ADR-SECURITY-B-01-sandboxed-runner-jobs.2026-11-16.md`:
  isolation; the definition's `runner_profile` selects the RuntimeClass.
- `docs/workflow-contract.md`: the runner's internal stage contract, which
  this layer sits above. Its clause C11, "Immutable review attempt", is the
  durability mechanism the runner-side interpreter reuses.
- `docs/references/2026-11-16-orchestration-plan.md`: the working plan.
- `apps/runner/src/lib/workflow.ts` and
  `apps/runner/src/lib/decisions/policy.ts`: today's stage lists and
  decision thresholds.
- `apps/runner/src/lib/decisions/backstops.ts`: the deterministic-first
  fallbacks the criteria evaluation reuses.
