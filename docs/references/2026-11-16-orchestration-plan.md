# Orchestration layer: plan so far

> Status: planning record, 2026-11-16. The tickets are filed on the BOOP
> board under the epic `BOOP-520`. The build order, the waves that run in
> parallel, the migration ledger and the verification live in
> [`../plans/2026-11-16-factory-orchestration-execution-plan.md`](../plans/2026-11-16-factory-orchestration-execution-plan.md).
> This file stays the record of the working plan and the evidence behind
> it.

Decisions live in the ADRs and in
[`2026-11-16-factory-decisions.md`](./2026-11-16-factory-decisions.md).
This file records the working plan, the evidence behind it, and what is
still open.

---

Companion document: [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
carries the end-state system design: diagrams, component responsibilities,
and the factory flow.

## Settled

| Question                                              | Decision                                                                                                                                                                             | Record                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Orchestration substrate                               | DBOS Transact (MIT), exact SDK pin                                                                                                                                                   | `ADR-WORKFLOW-B-02`                                |
| Database placement                                    | The receiver's own Postgres database, schema `dbos`                                                                                                                                  | `ADR-WORKFLOW-B-02`, amended 2026-11-16            |
| `ApplicationVersion` (D2)                             | One pinned version for the phase (`phase1`); `dbos.Patch` for code changes                                                                                                           | `ADR-WORKFLOW-B-02`, amended 2026-11-16            |
| Workflow ID vs run ID (D3)                            | Distinct deterministic IDs: run ID = Job name (`runs.id`), workflow ID = `review:{run_id}` stored on `runs.workflow_id`                                                              | `ADR-WORKFLOW-B-02`, landed `BOOP-526`             |
| Conductor                                             | Not used in Phase 1                                                                                                                                                                  | `ADR-WORKFLOW-B-02`                                |
| State split (public surface vs private runtime store) | Adopted from kagent                                                                                                                                                                  | `ADR-WORKFLOW-B-02`                                |
| Execution engines (harness) in runner profiles        | Adopted from kagent                                                                                                                                                                  | `ADR-WORKFLOW-B-03`                                |
| Runner packaging                                      | One image, runner types as receiver-resolved profiles (`review`, `review-autofix`), narrowed per-Job tokens, App key removed from runner Jobs                                        | `ADR-WORKFLOW-B-03`, landed `BOOP-538`/`564`/`565` |
| Operator MCP tool servers                             | Adopted in principle; deployment needs an explicit pugquilt request                                                                                                                  | this file                                          |
| The runner-side split                                 | The runner interprets a definition's stages; the receiver holds the workflow's position in time                                                                                      | `ADR-WORKFLOW-B-04`, 2026-11-16                    |
| Phase 1 scope (D4)                                    | All six Job-creation paths move into the in-process DBOS orchestrator                                                                                                                | 2026-11-16, landed `BOOP-526`                      |
| The run identity (D5–D6)                              | `boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`, `38 + len(facet)` characters (52 for the longest facet), with tenant + facet in the hash and the pull request demoted to an attribute | 2026-11-16, landed `BOOP-522`                      |
| Merge authority                                       | The coding foreman merges the PRs that met the acceptance criteria                                                                                                                   | factory brief, 2026-11-16                          |
| Themes                                                | A first-class concept shared by the foreman and the learning runner                                                                                                                  | factory brief, 2026-11-16                          |
| The ticket anchor                                     | A first-class input to a review, gathered into context and frozen with the other inputs                                                                                              | factory brief, 2026-11-16                          |
| The console's run vocabulary                          | Two label layers: the operator reads the wire vocabulary, the tenant reads plain words plus a line naming what it waits on                                                           | console architecture, 2026-11-16                   |
| The operator queue                                    | Its own `/queue` route, not a filter on the runs feed                                                                                                                                | console architecture, 2026-11-16                   |
| The durable lifecycle log                             | A strip on the run detail in both consoles, above the stage trace                                                                                                                    | console architecture, 2026-11-16                   |
| The console's scope                                   | The seven console tickets land end to end, receiver work included                                                                                                                    | console architecture, 2026-11-16                   |
| Goal authoring                                        | The tenant writes the goal and its acceptance criteria in the console; the criterion dimension stays platform-fixed                                                                  | console architecture, 2026-11-16                   |
| The goal hierarchy                                    | The tenant builds the initiative tree; the learning runner reports progress against it                                                                                               | console architecture, 2026-11-16                   |
| Theme lifecycle                                       | The tenant creates and confirms themes, and the foreman may propose one the tenant confirms or renames                                                                               | console architecture, 2026-11-16                   |

## Proposed

None for Phase 1. Phase 2 coding-profile decisions (App permission ceiling, coding trust envelope) remain open in `ADR-WORKFLOW-B-03` and `docs/plans/2026-11-16-factory-orchestration-execution-plan.md`.

---

## Engines considered and rejected

| Engine                    | Why it lost                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| Restate                   | BSL 1.1; a second stateful service; strong model, but DBOS needs no new service                  |
| Windmill                  | AGPL with commercial-wrapping restrictions; authoring UI is a product surface we have not chosen |
| Trigger.dev (self-hosted) | Six services and 12 GB+; checkpoint-resume is Cloud-only                                         |
| Trigger.dev (Cloud)       | Tenant content and execution leave the cluster; recurring spend                                  |
| Flyte 2                   | Python-first; no durable external-event wait; no per-key serialization                           |
| kagent                    | Agent control plane, not orchestrator or isolator. Overlaps runner and substrate at once         |
| Receiver-hosted engine    | We would build waits, timers, and replay ourselves                                               |

### kagent

Apache 2.0 and a CNCF project, so license and governance are clean. It is a
Kubernetes-native **agent control plane**: `Agent`, `AgentTemplate`, `Harness`,
`ModelConfig`, and `SandboxTemplate` resources, a controller, PostgreSQL for
sessions and A2A history, a UI, and a CLI. Harnesses include its own Go and
Python ADKs, Codex, Claude, and custom runtimes. Sessions support suspend,
resume, checkpoint, and fork, and it ships MCP tool servers for Kubernetes,
Istio, Helm, Argo, Prometheus, Grafana, and Cilium.

Rejected for three reasons:

1. **It replaces the wrong two layers at once.** Its Session durability overlaps
   the DBOS substrate, and its Harness and MCP tool execution overlaps the
   runner pipeline. Adopting it means giving up both decided designs, not
   slotting in one component.
2. **It knows nothing about Boop's domain.** No Jev criteria, no 30-skill review
   catalog, no STE polisher, no per-stage telemetry contract, no tenant RBAC or
   pricing tier, no GitHub PR semantics, no finding ledger. All of that is the
   product.
3. **Its sandboxes are not a kernel boundary.** The architecture doc describes a
   `Sandbox` as an owner-scoped scratch environment with process and file
   access and an expiration, and names no isolation backend. It does not
   substitute for gVisor, and treating it as isolation would be an unverified
   assumption.

It is worth watching as a **peer** rather than a dependency: it is the closest
public project to the control-plane shape Boop is building, and its Harness
model (bring Codex, Claude, or a custom runtime) is a useful reference for how
runner profiles could name their execution engines. Its MCP tool servers are
also directly useful to an **operator** of the cluster, independent of Boop.

The condition that would reopen it: if Boop decides to stop owning its agent
runtime and become a layer over a generic one. That is a product decision about
what Boop sells, not an infrastructure call.

**Adopted (2026-11-16), maintainer decision:** the three ideas worth taking
are adopted. See "Adopted from kagent" below for what each means concretely.
Adoption does not reopen the rejection as a dependency, and it does not settle
`ADR-WORKFLOW-B-03`, whose App-key question is still open.

---

## Phase 1: wrap the review Job

Phase 1 changes ingress and orchestration only. The runner's internal
stages (`docs/workflow-contract.md`) do not change.

### Shape

```
webhook -> HMAC + delivery ring + predicate gates -> InsertQueuedRun (ensurePR + runs queued)
        -> in-process Orchestrator.EnqueueReview (dbos.Enqueue)
           (run ID: boop-{facet}-{owner[:10]}-{repo[:10]}-{d10},
            workflow ID: review:{run_id} stored on runs.workflow_id,
            partitioned queue "review", key {tenant_id}/{owner}/{repo}, concurrency 1)

review workflow (DBOS, in-process inside boop-receiver)
  step submit-review-job: SubmitIntent (runs -> Lease -> Job); on failure -> project-submit-failure
  step project-running:   UpdateRunStatus(running) (stamps started_at)
  Recv:                   review-terminal:{run_id}, timeout = activeDeadlineSeconds + 5m slack
  step reconcile-terminal: UpdateRunStatus + FinishLatestRunAttempt + DeletePendingReview

runner Job (unchanged)
  terminal POST /api/runs/{id}/status -> RecordStatus -> in-process Orchestrator.NotifyRunTerminal (dbos.Send)
```

The existing Lease (BOOP-16) stays until parity is proven, then retires.
The `pr_pending_reviews` coalescing stays as is in Phase 1.

### Spike checks

Local first, with `dbos postgres start`. Staging only after an explicit
request.

| #   | Check                 | Pass condition                                                                                                                                                                                     |
| --- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Atomic ingress        | The receiver enqueues inside its own transaction, and a rollback leaves no workflow. Or the transaction API does not cooperate, which settles the database placement the other way.                |
| 1   | Run once per SHA      | Two starts with the same workflow ID produce one execution and one Job. Record what a second start with a different payload returns.                                                               |
| 2   | Serialization         | Two concurrent advances on one partition key run in order.                                                                                                                                         |
| 3   | Job handoff           | Kill the receiver after Job creation and before the step checkpoints. The step re-runs, the Job create hits `AlreadyExists`, and the step treats that as success.                                  |
| 4   | Parked wait           | A `Recv` with a multi-day timeout survives a restart and resumes on the message.                                                                                                                   |
| 5   | Missing partition key | Enqueue without a key on the partitioned queue. Confirm it stays `ENQUEUED`; the interpreter needs a guard and a test.                                                                             |
| 6   | Client `Send`         | The DBOS client can send from the HTTP handler, and the message reaches a parked workflow. If not, use the in-process context. Gates the completion bridge, and gates the foreman's dispatch path. |
| 7   | Rolling deploy        | With a pinned `ApplicationVersion`, a workflow started before a code change recovers and continues. Record the fork procedure for the bumped case.                                                 |
| 8   | Reconcile sweep       | The sweep is gone: atomic ingress makes "committed but no workflow" impossible. Confirm no event can reach that state.                                                                             |
| 9   | Measure               | Postgres load, enqueue-to-start latency, recovery time, system-table growth per review.                                                                                                            |

### Phase 1 tickets (filed on the Kaneo BOOP board)

Under the epic `BOOP-520`. The phase order is 1a (the engine), 1b (the
durable event log and the `issues` trigger), 1c (the profile schema with one
profile), 1d (the definitions), 1e (the routing table across runners).

| Ticket   | What                                                         | Phase          |
| -------- | ------------------------------------------------------------ | -------------- |
| BOOP-521 | Spike harness: checks 0–9 as Go tests against local Postgres | 1a             |
| BOOP-522 | Run identity: the new id format, the hash, and migration 63  | 1a             |
| BOOP-523 | DBOS client wiring in the receiver                           | 1a             |
| BOOP-524 | `ReviewIntent` and the shared submit service                 | 1a             |
| BOOP-525 | The review workflow: submit, wait, reconcile                 | 1a             |
| BOOP-526 | Ingress: the six paths resolve an intent and enqueue         | 1a             |
| BOOP-527 | Completion bridge in the terminal POST                       | 1a             |
| BOOP-528 | Reconciler and Lease role changes                            | 1a             |
| BOOP-529 | Projection of workflow state into the stage timeline         | 1a             |
| BOOP-530 | Secrets and the deployment wiring                            | 1a             |
| BOOP-531 | Docs                                                         | 1a             |
| BOOP-532 | Index the frozen-input digests                               | 1a, standalone |
| BOOP-535 | The definition schema and its contract test                  | 1d             |
| BOOP-533 | The runner-side interpreter                                  | 1d             |
| BOOP-534 | The PR Review definition and its two acceptance levels       | 1d             |
| BOOP-536 | The durable event log                                        | 1b             |
| BOOP-537 | The `issues` trigger                                         | 1b             |
| BOOP-538 | The profile schema and one profile                           | 1c             |

The reconcile sweep is gone: atomic ingress makes "committed but no workflow"
impossible, so the sweep's ticket and its table are not filed.

### The data model and the factory's runners (filed)

The anchor, the ticket, the graph and the routing table are the
substrate the brief's scenario needs and no ticket covered. The
factory's five runners are the brief's own list. Both are filed and
both are in the execution plan's waves.

| Ticket   | What                                                                    | Phase     |
| -------- | ----------------------------------------------------------------------- | --------- |
| BOOP-559 | The run anchors to a subject, and the pull request is an attribute      | 1a        |
| BOOP-560 | The ticket is a first-class object, with its state and its links        | 1b        |
| BOOP-561 | The link graph keeps typed edges between PRs, tickets, commits and runs | 1b        |
| BOOP-562 | The routing table maps an event to a profile                            | 1e        |
| BOOP-563 | The tenant's routing and threshold bounds                               | 1e        |
| BOOP-564 | The receiver mints a narrowed per-Job token                             | 1c        |
| BOOP-565 | Autofix is its own profile                                              | 1c        |
| BOOP-566 | The `gvisor` RuntimeClass and a node that accepts the shim              | isolation |
| BOOP-567 | Runner Jobs run under gVisor, behind its own flag                       | isolation |
| BOOP-568 | The gVisor compatibility script measures the overhead                   | isolation |
| BOOP-569 | Epic: the factory's runners                                             | 2         |
| BOOP-570 | A runner can ask the receiver to start a workflow                       | 2         |
| BOOP-571 | The triage runner                                                       | 2         |
| BOOP-572 | The planning runner                                                     | 2         |
| BOOP-573 | The coding runner                                                       | 2         |
| BOOP-574 | The coding foreman                                                      | 2         |
| BOOP-575 | The learning runner                                                     | 2         |

### Gating rules

- Feature flag `orchestrator_dbos` defaults off. The current path stays the
  default.
- pugquilt is live. Inspect read-only. No `kubectl apply` without an
  explicit request.
- Validation for the receiver: `make -C apps/receiver test`,
  `make -C apps/receiver vet`, and `make -C apps/receiver api-drift` only if
  an OpenAPI shape changes.

---

## Phase 1d and 1e: definitions and routing

Full shape in `ADR-WORKFLOW-B-04` (Proposed). The short version:

- **Definitions are versioned YAML in the repo**, validated by a contract
  test, digest-frozen into instances. Fields: entry state, goal with
  machine-checkable criteria, checkpoints, stages with exit criteria
  (deterministic first, Jev second, threshold default 0.8), retry with
  rewind-to-checkpoint, per-stage and per-workflow deliverables, deadline.
- **The runner interprets a definition's stages**, and the receiver holds the
  workflow's position in time. Settled 2026-11-16. Per-stage state is the
  runner's; per-workflow state is the receiver's. The receiver never
  evaluates a criterion.
- **Routing is a table** whose defaults mirror the receiver's current
  hardcoded event switch, generated so the two cannot drift. Tenant
  overrides stay within bounds: thresholds and enablements, never
  net-new stages.
- **Cross-workflow dispatch is explicit in definitions** (child workflow
  or signal), with parent-child lineage in the instance rows.

Phase 1d needs one profile, not five: the definition schema and the
interpreter work against the `review` profile alone. Phase 1e, the routing
table across runners, waits for every profile to exist.

### Tickets

| Ticket   | What                                                   | Phase | State |
| -------- | ------------------------------------------------------ | ----- | ----- |
| BOOP-535 | Definition schema and its contract test                | 1d    | filed |
| BOOP-533 | The runner-side interpreter                            | 1d    | filed |
| BOOP-534 | The PR Review definition and its acceptance levels     | 1d    | filed |
| BOOP-562 | Routing table with generated defaults and a drift test | 1e    | filed |
| BOOP-563 | Tenant config bounds for thresholds and enablements    | 1e    | filed |

---

## Runner packaging: summary

Full evaluation in `ADR-WORKFLOW-B-03`. The short version:

- **Keep one runner image.** The image already contains the toolchains a
  coding runner would need. Separate images buy little while the credential
  boundary is unchanged.
- **Move credentials, not images.** Today every Job holds the App private key
  and mints a full-scope token. The change: the receiver mints a narrowed
  token per Job, the runner never sees the key. `BOOP-564`.
- **Autofix becomes its own profile.** A narrowed review token cannot push.
  This is the one visible behavior change. `BOOP-565`.
- **Profile tickets depend on B-03 being settled.** The profile schema
  itself (`BOOP-538`) does not, and it lands first.

---

## Runner sandboxing: summary

Full evaluation in `ADR-SECURITY-B-01`. The short version:

- **Keep Jobs; add gVisor.** Runner Jobs run under a `gvisor` RuntimeClass.
  gVisor is a userspace kernel, supports arm64, and needs no KVM. The cluster
  is arm64, so KVM-dependent runtimes are not an option.
- **No sandbox platform now.** Agent Sandbox is deferred until a runner needs
  stateful, interactive sessions. It is an orchestrator, not an isolator: it
  still runs on gVisor or Kata.
- **Rejected for the current cluster.** boxed (no Kubernetes, Docker driver
  shares the kernel), microsandbox (KVM, local/desktop), kiri (desktop Docker
  replacement), k7 (KVM for fast backends, own platform, no Go SDK).
- **Isolation is layered.** gVisor protects the host kernel; the existing
  NetworkPolicy protects the network; the per-Job scoped token in B-03
  protects credentials. gVisor does not stop the LLM shell from reading files
  the runner process can read.

### Compatibility checks

Run on a single arm64 node before any rollout. pugquilt stays untouched.

| #   | Check           | Pass condition                                                                                                 |
| --- | --------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | `runsc` install | The node OS accepts the shim and the `gvisor` RuntimeClass schedules a pod.                                    |
| 2   | Toolchains      | `node`, `tokenade`, `git`, Python, Go, Java, and Rust report their pinned versions under gVisor.               |
| 3   | Real work       | A clone, a file edit, and a representative test run succeed under gVisor.                                      |
| 4   | Network         | The existing `allow-runner` policy still permits GitHub and OpenRouter and still blocks the metadata endpoint. |
| 5   | Overhead        | Wall-clock on the same workload is measured against `runc`; record the delta, not an assumption.               |
| 6   | Secrets         | The LLM shell cannot read the per-Job token file, or the gap is documented.                                    |
| 7   | Startup         | Pod start latency under gVisor is measured and compared with `runc`.                                           |

### Sandbox tickets

1. `BOOP-566` — install `runsc` and register the `gvisor` RuntimeClass on
   a test arm64 node, with the node selection that lands runner Jobs on
   it.
2. `BOOP-567` — set `runtimeClassName` on runner Jobs behind the
   isolation flag. The flag is its own, not `orchestrator_dbos`: the
   orchestration flag decides whether a review runs through the durable
   workflow, and the isolation flag decides whether the pod runs under a
   userspace kernel.
3. `BOOP-568` — compatibility checks 1–7 as a repeatable script, with
   the numeric overhead ceiling and the setup manifest's own test path
   in it.
4. The docs ride with the tickets above: `docs/operations.md` (node
   install), `docs/runner.md` (runtime) and `docs/infrastructure.md`
   (runtime dependency).

---

## Adopted from kagent (2026-11-16)

Three ideas adopted as design constraints. None makes kagent a dependency;
none of its code is imported.

### 1. Execution engines in runner profiles (harness)

A runner profile names its execution engine as data, the way kagent's
`Harness` resource selects its Go or Python ADK, Codex, Claude, or a custom
runtime.

- The profile field is `engine`; today's only value is `opencode`, the
  runner's embedded OpenCode host.
- A second engine lands only behind a contract: same tool surface
  (`run_command`, `read_file`, `git_diff`, the fixer's git allowlist), same
  telemetry and artifacts, or it is profile-gated.
- Recorded in `ADR-WORKFLOW-B-03` under "Execution engines (harness)".

### 2. The state split: public surface vs private runtime store

- **The public surface owns interaction semantics:** webhooks, the tenant
  API, the CLI, the consoles define what a caller can ask for.
- **A private runtime store owns durable publication:** the DBOS system
  tables. Runs write, the receiver persists, callers read projections.
- **The store never performs network work:** publication is transactional
  with the run's outcome; anything that talks to GitHub, OpenRouter, or
  Kubernetes happens in a runner step.

Boop already runs this shape; the principle keeps it from drifting.
Recorded in `ADR-WORKFLOW-B-02` under "Adopted principle: the state split".

### 3. Operator MCP tool servers

The kagent MCP tool servers for Kubernetes, Istio, Helm, Argo, Prometheus,
Grafana, and Cilium, for the operator of the cluster, independent of Boop.

Adopted in principle. Two gates before any deployment:

1. **Standalone availability is not verified.** If the servers require the
   kagent control plane to run, adopting them means running a rejected
   dependency, which contradicts the rejection. Verify they run standalone
   first.
2. **pugquilt is live.** Even a cluster-scoped deployment needs an explicit
   request. The local-first shape needs no cluster change: run the servers
   on the operator's machine against the kubeconfig.

Suggested ticket: verify standalone operation locally; deploy only after
that, and only on an explicit request.

### Tickets added

11. `BOOP-538` — Profile schema: add the `engine` field and plumb it through
    the receiver's Job builder and the runner's config. Lands before the
    credential boundary, which reads the profile's permission set.
12. Operator MCP evaluation: verify standalone operation of the tool
    servers on the operator's machine; no cluster change. Not filed: it is
    gated on standalone operation, and the execution plan lists it as
    deliberately not scheduled.

---

## Corrections made while planning

- **Adapter boundary.** The adapter covers start, signal, status, list, and
  fork. In-workflow `Recv`, `Sleep`, and checkpointing are not portable. An
  earlier statement said otherwise.
- **Atomic ingress adopted, not dropped.** An earlier revision put the
  DBOS system schema in a second database, which ruled out enqueueing in
  the same transaction as the event row and required a reconcile sweep to
  close the gap. The maintainer settled the opposite on 2026-11-16: the
  system schema lives in the receiver's own database under the `dbos`
  schema, `WithEnqueueTransaction` commits the enqueue with the receiver's
  own writes, and the reconcile sweep is deleted. This entry is the
  correction record, not the design.
- **Review token scope.** The review runner was described as read-only in
  earlier planning. The code mints a full-scope token and pushes autofix
  commits when the flag is on.
- **ADR sequence.** `ADR-WORKFLOW-B-01` was originally referenced in
  `docs/workflow-contract.md` before a file existed on disk;
  `docs/adrs/ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md` now
  exists and points to `docs/workflow-contract.md` (clause C10).
- **Sandbox candidate list.** The review runner was compared against Agent
  Sandbox, boxed, microsandbox, kiri, and k7. Only gVisor fits the arm64,
  KVM-less cluster; see `ADR-SECURITY-B-01`.

---

## Open items

- ~~Which App key signs for a tenant.~~ **Resolved (`BOOP-564`):** one
  platform App signs for every tenant; receiver mints narrowed per-Job
  installation tokens (`<job-name>-github-token` Secret).
- ~~Whether the receiver can send from the HTTP handler.~~ **Resolved
  (spike check 6, `BOOP-527`):** `RecordStatus` calls in-process
  `Orchestrator.NotifyRunTerminal` (`dbos.Send`) directly.
- ~~Long-running Job token strategy (review/autofix).~~ **Resolved
  (`BOOP-564`):** effective `activeDeadlineSeconds` is capped at 3300s
  (below the 1h installation token TTL). Longer coding Jobs remain open
  for Phase 2 (`ADR-WORKFLOW-B-03`, Open question 3).
- App ceiling: editing the one platform App vs a second App for
  write-capable coding profiles. `ADR-WORKFLOW-B-03`, Open question 4
  (Phase 2).
- gVisor install path on the node OS. Measured FAIL on arm64 16K-page
  nodes (`BOOP-568`, `docs/references/2026-11-19-gvisor-compat-results.md`);
  unblocking needs a 4K-page node image or dedicated sandbox pool.
- Measured gVisor overhead on a real review. Blocked on a 4K-page node
  (`BOOP-566` / `BOOP-567`).
- Whether coding Jobs need a persistent workspace PVC. B-01, Open question 4.
- Whether any node has KVM, which would reopen Kata and k7. B-01, Open
  question 5.
- Standalone operation of the kagent MCP tool servers. Gate for the
  operator-MCP adoption, this plan.
- Where Jev calls run for definition criteria. **Settled 2026-11-16: in the
  runner**, which carries the decisions client and judges the work it did.
  `ADR-WORKFLOW-B-04`, Open question 2.
- ~~Tenant override bounds and the initial deterministic-criterion
  vocabulary.~~ **Settled (`BOOP-552`):** closed 6-dimension vocabulary,
  tenant threshold bounds 0.5–0.95 (default 0.8). `ADR-WORKFLOW-B-04`,
  Open question 4.
- How a definition reaches the Job: a per-Job ConfigMap or a static mount.
  The contract is fixed, the mechanism is not. `ADR-WORKFLOW-B-04`,
  Open question 1.
- Whether the two acceptance levels are goal criteria or stages. Modelled as
  two goal criteria on one run. `ADR-WORKFLOW-B-04`, Open question 3.
