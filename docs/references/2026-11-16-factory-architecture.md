# Factory architecture: proposed system design

> Status: planning record, 2026-11-16. Companion to
> [`2026-11-16-orchestration-plan.md`](./2026-11-16-orchestration-plan.md)
> and
> [`2026-11-16-console-architecture.md`](./2026-11-16-console-architecture.md)
> (the console's information architecture and flows).
> Decision records carry the decisions; this document carries the system
> they add up to: diagrams, responsibilities, and the end-state shape.
>
> Settled: DBOS substrate (`ADR-WORKFLOW-B-02`), one runner image with
> receiver-resolved profiles (`ADR-WORKFLOW-B-03`, landed in Phase 1 via
> `BOOP-538`, `BOOP-564`, `BOOP-565`), gVisor isolation
> (`ADR-SECURITY-B-01`), definitions and routing (`ADR-WORKFLOW-B-04`),
> durable state contract (`ADR-WORKFLOW-B-01`).
>
> Settled by the maintainer on 2026-11-16, during Phase 1 planning (D1–D6)
> and reconciled against the landed Phase 1 implementation on 2026-12-22:
> the DBOS system schema lives in the receiver's own database under the
> `dbos` schema, not in a second database (D1); the application version
> is pinned to `phase1` rather than bumped per release (D2); the run ID
> (`boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`, D5–D6) and workflow ID
> (`review:{run_id}`, stored on `runs.workflow_id`, D3) are distinct
> deterministic identifiers; **the runner interprets a definition's
> stages and the receiver holds the workflow's position in time**; all
> six Job-creation paths enqueue through the in-process DBOS orchestrator
> when `BOOP_ORCHESTRATOR_DBOS=1` (D4); and the factory brief settles
> merge authority, themes, and the ticket anchor.

---

## 1. End-state system map

The factory in one picture. Boxes marked (today) exist; everything else is
proposed and gated on the ADRs above.

```
                          event sources
     GitHub ─────────────────────┐
     Linear, other (later) ──────┤
                                 ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  boop-receiver: control plane (Go, 1 replica)                    (today)    │
│                                                                             │
│  ingress                    router                    credential authority   │
│  HMAC verify                route table               platform GitHub App    │
│  delivery ring              event+predicate           narrowed per-Job       │
│  prs upsert        ──────▶  ─────────────▶ workflow ─ tokens (per-Job Secret) │
│  tenant resolution          picks definition         no key in any Job      │
│  coalescing                 + runner profile                                │
└──────────────┬──────────────────────────────────────────────┬───────────────┘
               │                                              │
               ▼                                              ▼
┌──────────────────────────────────────────┐   ┌────────────────────────────────────────────┐
│  orchestrator: DBOS Transact (MIT, Go)   │   │  runner execution: one-shot K8s Jobs       │
│  in the receiver process                 │   │  one image, profiles as data               │
│  same database, schema `dbos`            │   │  interprets the definition's stages        │
│                                          │   │                                            │
│  workflow instances (run-once per key)   │   │  review (today) · autofix profile          │
│  the parked state, the workflow-level    │   │  later: triage · planning · coding ·       │
│  halt, child workflows and signals       │   │                                        │
│  partitioned queue: key = tenant/repo    │──▶│        foreman · learning                  │
│  Recv / Sleep: parked instances          │   │                                            │
│  step checkpoints · durable retries      │◀──│  terminal POST resolves the waiting step   │
│  fork for retrigger and version moves    │   │                                            │
└──────────────┬───────────────────────────┘   └──────────────────┬─────────────────────────┘
               │                                                  │
               ▼                                                  ▼
┌──────────────────────────────────────────┐   ┌────────────────────────────────────────────┐
│  state                                   │   │  isolation and network                      │
│                                          │   │                                            │
│  DBOS `dbos` schema (same DB):           │   │  gVisor RuntimeClass on runner Jobs        │
│    workflow truth                        │   │  pod hardening (non-root, RO root,         │
│    findings, telemetry, projections      │   │    caps dropped, seccomp)                  │
│  consoles read projections               │   │  default-deny NetworkPolicy; runner        │
│  (public surface, no network work in     │   │    egress = GitHub + OpenRouter only       │
│   the store)                             │   │  per-tenant PVC at /work (today)           │
│  RustFS: artifacts (today)               │   │                                            │
└──────────────────────────────────────────┘   └────────────────────────────────────────────┘
```

Read it left to right: an event enters through the receiver's existing
ingress, the router maps it to a workflow definition and a runner profile,
the DBOS orchestrator runs the instance, and the instance's steps drive
one-shot Jobs. Job completion comes back the same way reviews report
today.

---

## 2. The runner execution stack, layered

Three controls defend three different things. gVisor, the scoped token,
and the NetworkPolicy compose; none replaces another. This is the
diagram behind `ADR-SECURITY-B-01` and `ADR-WORKFLOW-B-03`.

```
threat                                    control                          record
────────────────────────────────────      ────────────────────────────      ─────────────────────
LLM-generated command escapes             gVisor RuntimeClass:              ADR-SECURITY-B-01
  to the host kernel                      userspace kernel boundary

LLM-generated command reads               receiver-minted, narrowed         ADR-WORKFLOW-B-03
  credentials it should not see           per-Job token in a per-Job
                                          Secret; App private key
                                          never enters the Job

runner reaches what it must,              default-deny NetworkPolicy        today
  and nothing else                        + DNS; egress allowlist
                                          (GitHub, OpenRouter)

runner tampers with its own image         pod hardening: non-root,          today
                                          read-only root, caps
                                          dropped, seccomp default

one tenant sees another's data            per-tenant PVC + Lease            today
                                          + tenant resolution on every
                                          path (fails closed)

a stalled or runaway run                  Job deadline; DBOS durable        ADR-WORKFLOW-B-02
                                          retry budget, halt + notify
```

The gap this diagram makes visible: gVisor does not stop the LLM shell
from reading files the runner process can read. Only the token boundary
(third row from the top) constrains that, which is why `B-03`'s three
settlement decisions gate the coding profile.

---

## 3. Workflow instance lifecycle

One DBOS workflow per unit of work. The interpreter walks the
definition's stages; criteria gate each stage; failure rewinds to the
named checkpoint.

```
            enqueue (workflow ID = dedupe key)
                        │
                        ▼
              ┌──────────────────┐      partitioned queue
              │    instance      │      key = tenant/repo
              │  created         │      concurrency 1 per key
              └────────┬─────────┘
                       │ dequeued
                       ▼
              ┌──────────────────┐   stage i passes criteria
        ┌────▶│  running stage i │──────────────────────────┐
        │     └────┬────────┬────┘                          │
        │          │        │ criteria fail                 │
        │ criteria │        ▼                               │
        │ pass     │  ┌──────────────────┐                  │
        │          │  │ rewind to        │──── attempts < N ┘
        │          │  │ checkpoint       │
        │          │  └────────┬─────────┘
        │          │           │ attempts = N
        │          ▼           ▼
        │     ┌──────────────────────────────┐
        │     │ stage parks (Recv / Sleep)   │──── event or timeout ───┐
        │     │ runner Job in flight,        │                         │
        │     │ human approval, child flow   │                         │
        │     └──────────────────────────────┘                         │
        │                                                              │
        │              ┌───────────────────────────────────────────────┘
        │              │
        │              ▼
        │     ┌──────────────────┐   all stages pass
        └─────│  next stage      │──────────────┐
              └──────────────────┘              ▼
                                   ┌──────────────────────────────┐
        definition digest          │  completed: deliverable      │
        mismatch on resume ──────▶ │  recorded; projections       │
        fork to new version        │  written; parent signaled    │
                                   └──────────────────────────────┘
        deadline expiry, or halt: notify + terminal state, never silent
```

Guarantees the shape gives for free (from `ADR-WORKFLOW-B-02`): a
redelivered event cannot create a second instance (workflow ID); a
receiver restart resumes every instance from its last completed step;
parked instances cost nothing but rows; a retrigger is a fork from a
named step.

---

## 4. Sequence: PR opened, review workflow, completion

The first workflow the engine runs is today's review, wrapped. The
runner does not change.

```
GitHub              receiver                    DBOS                    runner Job
  │                    │                          │                          │
  │ pull_request       │                          │                          │
  │ opened             │                          │                          │
  ├─ HMAC, ring, ─────▶│                          │                          │
  │  prs upsert        │ router: pr-review        │                          │
  │                    │ definition v1,           │                          │
  │                    │ profile review           │                          │
  │                    ├─ enqueue ───────────────▶│ instance created         │
  │                    │  run ID =                │ (run-once per SHA)       │
  │                    │  boop-{facet}-{owner[:10]}-│                         │
  │                    │  {repo[:10]}-{d10}       │                          │
  │                    │  workflow ID =           │                          │
  │                    │  review:{run_id}         │                          │
  │                    │  (stored on runs.workflow_id)                       │
  │                    │                          │ step: submit-review-job ─▶
  │                    │                          │  deterministic name,     │
  │                    │                          │  per-Job scoped token    │
  │                    │                          │ step: project-running    │
  │                    │                          │  (runs.status = running) │
  │                    │                          │                          │ stages
  │                    │                          │                          │ run
  │                    │                          │                          │ evaluate the
  │                    │                          │                          │ criteria,
  │                    │                          │                          │ report the
  │                    │                          │                          │ verdict
  │                    │                          │ Recv: review-terminal:   │
  │                    │                          │  {run_id} (deadline+5m)  │
  │                    │◀── terminal POST ────────────────────────────────────┤
  │                    │ dbos.Send to workflow ──▶│                          │
  │                    │                          │ step: reconcile-terminal │
  │                    │                          │  (terminal status,       │
  │                    │                          │   attempt, pending row)  │
  │                    │                          │ completed: projections   │
```

The receiver's existing roles are unchanged: it verifies, resolves,
upserts, and proxies status. What changes is that the terminal POST now
also resolves a parked workflow step.

**The two identities are different strings and both are load-bearing.** The
run ID is the Job name, the `runs` primary key, and the URL segment in
every runner POST. It is bounded and hashed, and it carries the facet, so
two runner types working one SHA are two runs. The workflow ID is the
DBOS dedupe key. It is descriptive, it is stored on the run row, and the
terminal POST addresses the workflow by that stored column rather than by
reconstructing a name. Neither identity is the pull request number alone
any more.

**Criteria are evaluated by the runner, not by the receiver.** The runner
interprets a definition's stages and judges the work it did; the receiver
holds the workflow's position in time. The reconcile step above records
the terminal state and the workflow-level outcome, and it does not
evaluate a criterion. `ADR-WORKFLOW-B-04` carries the seam in full.

---

## 5. The factory flow, end to end

The expansion the whole effort points at. Every box is a workflow
definition plus a runner profile; every arrow is either an event route
or an explicit child dispatch in a definition.

```
 issue opened ───▶ triage runner            (issues webhook, read-only)
                     │ validates defect, records triage outcome
                     │ child dispatch
                     ▼
                  planning runner           (tickets RW, no code)
                     │ development plan on the ticket; may open tickets
                     │ child dispatch
                     ▼
                  coding foreman             (dispatch authority, no repo writes)
                     │ groups plans into thematic work
                     ├────▶ coding runner × N   (branch-only writes)
                     │        commits on feature branches
                     │        ◀── completions
                     │ pre-review criteria met?
                     │        yes: open PR ─────▶ GitHub event
                     │        no:  dispatch fixes, loop
                     ▼
                  review runner (PR review)  (today's pipeline, wrapped)
                     │ summary + inlines; merge-signal verdict
                     │ feedback events ──▶ foreman dispatches fixes
                     │ loop until goal criteria met
                     ▼
                  merge (authority: the coding foreman, settled by the brief)
                     │
                     ▼
                  push to main ───▶ learning runner
                                     (repo read; knowledge store writes)
```

Trust is enforced per profile, not per promise: triage and planning hold
no repo write scope, coding holds branch-only scope under
`ADR-WORKFLOW-B-03`'s decisions, the foreman's authority is dispatch only,
and merge authority stays a human decision until a separate ruling.

---

## 6. Component responsibilities

| Component            | Owns                                                                                                                                  | Does not own                                                               | Record             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------ |
| Receiver ingress     | HMAC, delivery ring, `prs` upsert, tenant resolution, coalescing                                                                      | Routing decisions, workflow state                                          | today              |
| Router               | Event+predicate to definition and profile                                                                                             | Webhook verification, Job submission                                       | `B-04`             |
| Orchestrator (DBOS)  | Workflow instances, the parked state and what it waits on, the workflow-level halt, child workflows and signals, the event log        | Stage criteria, the per-stage retry budget, the rewind target, the verdict | `B-02` + the split |
| Definitions          | Goal, stages, criteria, retries, deliverables                                                                                         | Stage interpretation and criteria evaluation                               | `B-04`             |
| Credential authority | Platform App key, narrowed per-Job tokens, per-Job Secrets                                                                            | Runner-side tool gating                                                    | `B-03`             |
| Runner Jobs          | Stage work, tool execution, GitHub writes under scoped tokens, **interpreting a definition's stages and judging their exit criteria** | Orchestration state                                                        | today + `B-03`     |
| Isolation layer      | Kernel boundary (gVisor), network policy, pod hardening                                                                               | Secret confinement inside the Job                                          | `SECURITY-B-01`    |
| State split          | Public surface = APIs and consoles; private store = DBOS tables; store does no network work                                           | Interactive semantics in the store                                         | `B-02` (adopted)   |
| Consoles and CLI     | Projections, stage timeline, lineage reads                                                                                            | Durable truth (they read, never own)                                       | today              |

---

## 7. What lands when

| Phase     | Lands                                                                                                                                                  | Gated on                                               | Tickets                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------- |
| 1a        | The engine: DBOS spike, ingress behind a flag, the review workflow, the completion bridge, the reconciler and Lease roles, the projection, the secrets | Landed (`BOOP-521`–`BOOP-532`)                         | BOOP-521 to BOOP-532         |
| 1b        | The durable event log, and the `issues` trigger                                                                                                        | `BOOP-536` landed; `BOOP-537` open                     | BOOP-536, BOOP-537           |
| 1c        | The profile schema with one profile, the narrowed per-Job token, and autofix as its own profile                                                        | Landed (`BOOP-538`, `BOOP-564`, `BOOP-565`)            | BOOP-538, BOOP-564, BOOP-565 |
| 1d        | The definition schema, the runner-side interpreter, the PR Review definition                                                                           | 1a; `B-04`                                             | BOOP-535, BOOP-533, BOOP-534 |
| 1e        | The routing table across runners, and the tenant's bounds on it                                                                                        | 1c, and every profile                                  | BOOP-562, BOOP-563           |
| 2         | The runner expansion: triage, planning, coding, foreman, learning                                                                                      | Each its own trust envelope and product ruling         | BOOP-569 to BOOP-575         |
| Isolation | gVisor install, `runtimeClassName` on runner Jobs, compatibility checks                                                                                | Node OS accepts the shim; measured overhead acceptable | BOOP-566, BOOP-567, BOOP-568 |
| Data      | The anchor, the ticket, and the link graph                                                                                                             | 1a                                                     | BOOP-559, BOOP-560, BOOP-561 |

The work is tracked on the Kaneo BOOP board under the epic `BOOP-520`. The
build order, the waves that run in parallel and the migration ledger are in
[`../plans/2026-11-16-factory-orchestration-execution-plan.md`](../plans/2026-11-16-factory-orchestration-execution-plan.md).

## 8. Deliberately undecided

Named so nobody mistakes them for settled:

- **Coding trust envelope.** Branch policy, approval gates, cost caps for
  N-runner fleets. Own decision round before the runner expansion.

Settled by the factory brief on 2026-11-16, recorded here so nobody waits for
a decision that already exists:

- **Merge authority.** The coding foreman merges the PRs that met the
  acceptance criteria. Still open: the merge token's scope, and what happens
  when branch protection rejects the merge.
- **Thematic grouping.** A theme is a first-class concept shared by the
  foreman and the learning runner. Settled 2026-11-16: the tenant creates and
  confirms themes in the console, and the foreman may propose one that the
  tenant confirms or renames. Still open: how a ticket is matched to a theme.
- **The ticket anchor.** A ticket is a first-class input to a review. It is
  gathered into the agent's context, frozen with the other inputs, and one of
  the two acceptance levels measures the change against it. Still open: where
  the reference lives, and how a Linear ticket is identified when that
  integration arrives.
- **One runner image.** The brief says "pre-built images". The record is one
  image with runner types as profiles, and image splits are triggered rather
  than scheduled. Deliberate divergence, confirmed 2026-11-16.
- **The learning runner's output.** Themes holding accumulated product
  knowledge, plus progress against larger goals and initiatives. Settled
  2026-11-16: the goal hierarchy is a product surface the tenant authors, and
  the console shows it as a tree. Still open: what the learning runner infers
  beyond that tree.
- **Goal authoring.** Settled 2026-11-16: the tenant writes the goal and its
  acceptance criteria in the console, and the tenant builds the initiative tree.
  The criterion dimension behind each question stays platform-fixed. The
  console's answer is in
  [`2026-11-16-console-architecture.md`](./2026-11-16-console-architecture.md)
  §3.2.
