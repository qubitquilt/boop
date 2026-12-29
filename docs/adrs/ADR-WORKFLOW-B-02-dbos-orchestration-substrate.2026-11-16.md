# ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16

## Status

- `Settled`: 2026-11-16, maintainer choice in session.
- **Amended 2026-11-16**, after the Phase 1 plan review. The database
  placement, the `ApplicationVersion` policy, the ingress atomicity, and the
  identity of the workflow ID all changed. The amendments are marked below.
- **Phase 1 landed 2026-12-22** (`BOOP-521`–`BOOP-531`): in-process DBOS
  orchestrator (`BOOP_ORCHESTRATOR_DBOS`), same Postgres DB + `dbos` schema
  verified at boot, pinned `ApplicationVersion = "phase1"`, deterministic
  distinct `workflow_id = review:{run_id}` stored on `runs.workflow_id`,
  six-path ingress enqueue, `RecordStatus` wake bridge, reconciler gating,
  and workflow status projection into `runs.status`.
- **Amended 2026-12-29:** partition concurrency is mode-aware in
  `workflow.ReviewOptions` — 1 in shared mode (matching the per-repo
  Lease) and 10 (`workflow.ReviewPartitionConcurrency`) in isolated
  mode — and the deployed `boop-config` switched to
  `BOOP_REPO_MODE=isolated`, so up to ten reviews of one repository run
  at once, bounded further by the tenant's concurrency budget.

---

## Context

Thread B (workflow redesign) needs a durable orchestration layer for the
review pipeline and for the planned factory runners (triage, planning,
coding, foreman, learning). The layer must:

- start one run per tenant, repo, PR, and head SHA, and never a second;
- serialize runs per tenant and repo;
- park a workflow for hours or days while a runner Job or a human
  completes work, then resume on a message;
- retrigger from a named step without replaying completed work;
- run in Go next to the receiver, without a new stateful service.

Six substrates were evaluated: DBOS Transact, Restate, Windmill, Trigger.dev
(Cloud and self-hosted), Flyte 2, and a receiver-hosted engine. Restate and
Windmill fit parts of the need but add a second stateful service or a
license posture the product would have to carry. Trigger.dev self-hosting
drops checkpoint-resume, which is the feature that makes long waits cheap.
Flyte is Python-first and has no durable external-event wait. The
receiver-hosted option would require building waits, timers, and replay.

---

## Decision

Use **DBOS Transact** (MIT, Go SDK pinned to an exact version) as the
orchestration substrate. Run it in the **receiver's own Postgres database,
under the `dbos` schema** (amended 2026-11-16; this was a separate database
on the same cluster). Set `ApplicationVersion` to a **single pinned value for
the phase** (amended 2026-11-16; this was an explicit semver bumped per
release). Do not use Conductor or the enterprise module in Phase 1.

### Boundaries

- **DBOS owns:** workflow instances, step checkpoints, queues, `Recv` and
  `Sleep`, forking, and the system tables.
- **Boop owns:** workflow definitions, event routing, Job submission, runner
  contracts, tenant RBAC, and the projection of system state into the stage
  timeline and consoles.
- **The split, settled 2026-11-16** (`ADR-WORKFLOW-B-04` decision 2):
  **per-stage state is the runner's** and **per-workflow state is the
  receiver's**. The runner interprets a definition's stages and judges their
  exit criteria, because it carries the decisions client and did the work.
  The receiver holds the workflow's position in time: which definition an
  instance runs, the parked state and what it waits on, the workflow-level
  halt, child workflows and signals. The receiver never evaluates a
  criterion.

### Adopted principle: the state split

Adopted from kagent's architecture (2026-11-16) as a constraint on the
boundary above, not a change to it:

- **The public surface owns interaction semantics.** Webhooks, the tenant
  API, the CLI, and the consoles define what a caller can ask for.
- **A private runtime store owns durable publication.** The DBOS system
  tables are that store: runs write results, the receiver persists, and
  the public surface reads projections.
- **The store never performs network work.** Publication is transactional
  with the run's outcome; anything that talks to GitHub, OpenRouter, or
  Kubernetes happens in a runner step, not inside a store write.

Boop already runs this shape (runner telemetry POSTs, receiver persistence,
console reads); the principle keeps it from drifting.

### Correction to the earlier adapter claim

The engine adapter covers start, signal, status, list, and fork, plus the
one enqueue path Phase 1 actually uses: **transaction-aware enqueue**.
`WithEnqueueTransaction` takes a transaction the caller owns, so the
enqueue commits with the receiver's own writes. Ingress needs exactly
that, and an adapter that offered only the DBOS-owned enqueue would force
the receiver to give up the atomicity it depends on.

It does not cover what happens inside a workflow body: `Recv`, `Sleep`, and
step checkpointing are language-level semantics, and the workflow bodies
are explicitly DBOS-specific rather than portable behind the adapter.
Replacing DBOS later means rewriting those bodies. Only the glue around
them is portable.

### Mechanism

- **Run once:** the workflow ID carries dedupe. It is deterministic and
  distinct from the run ID (amended 2026-11-16; landed in `BOOP-526` as
  `review:{run_id}`, where `run_id` is
  `boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`). The run ID is the Job
  name and the `runs` primary key; the workflow ID is stored on
  `runs.workflow_id` at enqueue time so the terminal POST addresses the
  workflow by a stored column rather than by reconstructing a name.
- **Serialization:** a partitioned queue (`workflow.ReviewQueue` =
  `"review"`) with partition key `{tenant_id}/{owner}/{repo}` and
  `dbos.WithPartitionConcurrency(1)` (amended 2026-12-29 to mode-aware
  concurrency: 1 in shared mode, `workflow.ReviewPartitionConcurrency`
  = 10 in isolated working trees; see Status). DBOS does not allow a
  partition key and a deduplication ID together, so the workflow ID
  carries dedupe.
- **Ingress:** the receiver persists `prs` (`ensurePR`) and the initial
  `runs` row (`status = queued`, `workflow_id`, `enqueued_at`) atomically
  in one transaction (`InsertQueuedRun` / `CreateRerun`) on the shared
  Postgres database, then calls in-process `Orchestrator.EnqueueReview`
  (`dbos.Enqueue`). If `EnqueueReview` fails after a fresh insert,
  `RollbackQueuedRun` rolls back the queued row (and clears
  `superseded_by_id` on a lineage rerun's parent) so a delivery is never
  half-accepted; if a retry finds an existing `queued` row after a crash
  between commit and enqueue, it re-enqueues idempotently under the
  stored `workflow_id`. No reconcile sweep exists.
- **Completion:** the runner's terminal POST
  (`POST /api/runs/{id}/status`) reads `runs.workflow_id` and calls
  in-process `Orchestrator.NotifyRunTerminal` (`dbos.Send` on topic
  `review-terminal:{run_id}`, `BOOP-527`) to wake the parked workflow.
- **Versioning:** `BOOP_DBOS_APPLICATION_VERSION` is pinned to `phase1`
  across all replicas; code changes inside the phase use `dbos.Patch`.
  With the version pinned for the phase, parked workflows are never
  stranded, and no fork runbook is needed (amended 2026-11-16; a
  per-release bump stranded them, and auto-upgrade, which would not, is
  an Enterprise feature this decision excludes).
- **What the pin actually protects, measured 2026-11-16.** The spike's
  check 7 runs a bumped executor on its own, with no other executor in the
  process, and enqueues a workflow whose `ApplicationVersion` is the old
  version. The workflow **runs under the newer executor**. The version
  recorded on the workflow's row does not stop a later executor from
  picking it up. So the protection is not the pin on the workflow: it is
  that every deployment in the phase runs the **same** version, which
  leaves no newer executor to strand anything. That is exactly what
  pinning the version for the phase buys, and it is a stronger reason for
  the decision than the pin-on-the-workflow story. The fork path, which
  moves a workflow to a new version on purpose, is a Phase 2 item and the
  spike did not measure it.

---

## Affected threads and tickets

| Thread | Tickets                                                 | How this decision affects it                                                                                                                                        |
| ------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B      | Phase 1 set, `BOOP-521` to `BOOP-535` (epic `BOOP-520`) | Substrate, ingress, review workflow, completion bridge, projection, secrets, the definition schema, the runner-side interpreter                                     |
| B      | `BOOP-367`–`375`                                        | Retrigger and stage observability move to DBOS fork and system tables; the stage contract in `docs/workflow-contract.md` still governs the runner's internal stages |
| A      | `BOO-331`                                               | Coding and planning cost controls must map to queue rate limits and worker concurrency                                                                              |

---

## Consequences

### Positive

- One Postgres dependency. No server, no Redis, no registry, no new
  stateful service.
- MIT license for the open-source SDK. The enterprise module is not used.
- Run-once, per-repo serialization, durable waits, and fork come from the
  library rather than hand-built Leases and state markers.
- Go-native, in the same process and language as the webhook path.

### Negative and trade-offs

- The Go SDK is young and moved three minor releases in October 2026
  (v1.6.0, v1.7.0, v1.8.0). Pin the exact version and expect API churn.
- No open-source UI. Visibility is built in the Boop consoles from system
  tables.
- Versioning discipline is required within a phase. A phase boundary that
  changes the pinned version strands parked workflows, and auto-upgrade is
  an Enterprise feature this decision excludes.
- The DBOS system tables live in the receiver's own database, so the
  "private runtime store" is a schema rather than a separate database. That
  weakens the state split adopted below, and it was accepted for it: the
  alternative costs a second database, a second DSN, a second secret, a
  table the sweep needs, and a class of bug the sweep cannot fully close.
- Distributed recovery is a Conductor feature. Run a single receiver
  replica until this is revisited.
- System database growth and queue latency are unmeasured. The spike
  measures them before any production wiring.

---

## Open questions

None. Both Phase 1 verification checks are resolved:

1. ~~Whether the DBOS client can send a message from the HTTP handler
   (spike check 6).~~ **Resolved (`BOOP-521`, `BOOP-527`):** in-process
   `dbos.Send` from `RecordStatus` wakes the parked workflow on
   `review-terminal:{run_id}`.
2. ~~How the `ApplicationVersion` value is set in the release
   pipeline.~~ **Resolved (`BOOP-523`, `BOOP-530`):** configured via
   `BOOP_DBOS_APPLICATION_VERSION="phase1"` in
   `apps/k8s/base/deployment.yaml` (default `"phase1"` in
   `workflow.FromEnv`).

---

## References

- `docs/references/2026-11-16-orchestration-plan.md`: the plan this ADR
  settles.
- `docs/adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md`:
  runner packaging, which is decided separately.
- `docs/workflow-engine.md` and `docs/workflow-contract.md`: the review
  pipeline's existing engine and contract, which Phase 1 wraps and does
  not change.
- DBOS Go SDK `v1.8.0` (`github.com/dbos-inc/dbos-transact-golang`), MIT.
- `docs/adrs/NAMING.md`: filename convention. `B-01` had no file on disk
  when this record was written; `ADR-WORKFLOW-B-01-durable-state-contract`
  now exists and holds the pointer to the durable state contract.
- `docs/adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md`:
  the runner-side split this ADR's boundaries were amended to match.
