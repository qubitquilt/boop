# Execution Plan — the factory: durable substrate, console, and runners

> Date: 2026-11-16
> Type: cross-phase execution plan, following the 2026-11-04 backlog
> execution precedent (no phase number)
> Scope: BOOP-520 to BOOP-575, 54 tickets
> Relationship to tickets: a ticket's exit criterion gates its
> completion, not necessarily its merge. A change may merge before its
> exit criterion ran when the remaining criterion needs a change to a
> live system that nobody has authorised; the ticket then stays open,
> the board keeps it off `done`, and its tick here stays unticked. This
> plan orders the work, names the collisions, and records the
> dependency edges. When the board and this plan disagree, the board wins
> and this plan takes a correction commit the same day.
> Related: the three planning records in `docs/references/`, the ADRs in
> `docs/adrs/`, and the
> [2026-11-04 backlog execution plan](./2026-11-04-backlog-execution.md)
> (predecessor, complete).

---

## Current state

**The board.** 54 tickets: 51 under `BOOP-520` ("receiver — the review
pipeline runs on a durable orchestrator"), and the three review findings
under the console audit epic `BOOP-473`. All are in `to-do`. The epic
has one child epic, `BOOP-550` (the factory's Phase 2 console
surfaces), which has six, and one child epic `BOOP-569` (the factory's
runners), which has six. The dependency edges between them are recorded
on the board, and this plan states the order in prose the board's
relation graph cannot carry.

**The code.** The receiver creates a Job inside the webhook request. The
run id is the Job name and can reach 158 characters, past the 63
character Kubernetes cap. The console knows five run states
(`pending`, `running`, `succeeded`, `failed`, `canceled`) and two label
layers are not implemented. The runner's stage walk is a compiled array
of 32 sub-stages. There is no ticket, no theme, no goal, no edge
table, and no RuntimeClass anywhere under `apps/k8s/`.

**The migrations.** Schema version 72 on `main` (as of 2026-12-22;
started at v60 on 2026-11-16). Migrations are ordered and additive; a
landed migration is never edited.

**Phase 1 status (2026-12-22).** The Phase 1 durable workflow engine
(`BOOP-521`–`BOOP-531`, including `BOOP-540` and `BOOP-546` on the
console side) is landed on `main` behind `BOOP_ORCHESTRATOR_DBOS`
(default `"0"`). Production soak and flag retirement are tracked in
[operations.md](../operations.md#durable-orchestrator-dbos-configuration-and-rollout-boop-530).

**What is already true that this plan does not rebuild.** The attempt
and digest model landed on 2026-11-13 (`BOOP-1005`, `BOOP-1006`,
`BOOP-1007`). The durable stage state landed with `BOOP-370`. The
console's token system has a real axe gate and a negative control that
must exit nonzero. The `run_input_manifests` and `run_attempts` tables
already do content addressing the right way: a digest as a column,
indexed, foreign-keyed to the run. The factory is the layer above that
work, not a replacement for it.

---

## Decisions

Decisions D1 to D6 were taken by the maintainer on 2026-11-16 and are
recorded in `docs/references/2026-11-16-orchestration-plan.md`
("Settled") and, with their rationale, in
`docs/references/2026-11-16-factory-decisions.md`. They are listed
here because the execution order depends on them.

| ID  | Question                                                | Decision                                                                                    | Effect on the order                                                                                                         |
| --- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| D1  | Where does the DBOS system schema live?                 | Same Postgres database as the receiver, schema `dbos`                                       | The webhook handler enqueues inside the same transaction as the `prs` upsert. The reconcile sweep is deleted, not deferred. |
| D2  | What is the `ApplicationVersion` policy?                | One pinned version for the phase; `dbos.Patch` for code changes                             | No parked workflow is ever stranded, so no fork runbook gates Phase 1.                                                      |
| D3  | What identifies a workflow?                             | The run id is the Job name; the workflow id is descriptive and stored on `runs.workflow_id` | The terminal POST addresses the workflow by a stored column, not a reconstruction.                                          |
| D4  | How many Job-creation paths move into the orchestrator? | All six                                                                                     | `BOOP-524` and `BOOP-526` are one slice of real work, not a small one.                                                      |
| D5  | Is the run id tenant-scoped?                            | The visible part stays owner-keyed; the tenant id goes into the hash                        | The cross-tenant collision is removed at no cost in the visible part.                                                       |
| D6  | What is the id format?                                  | `boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`                                               | 38 + `len(facet)` characters, 52 for the longest facet, always under the 63 character cap.                                  |

The five decisions the factory brief itself settled (merge authority,
themes, the ticket anchor, one runner image, the learning runner's
output) are in `docs/references/2026-11-16-factory-decisions.md`.

**The split that decides where the engine lives.** The runner
interprets a definition's stages; the receiver holds the workflow's
position in time. Per-stage state is the runner's; per-workflow state
is the receiver's. The receiver never evaluates a criterion. This is
why `BOOP-533` (the interpreter) is a runner ticket and `BOOP-535`
(the definition schema) is a runner and receiver ticket, and why
`BOOP-534` (the PR Review definition) needs no receiver work at all.

---

## Tracks

Six tracks. Tracks 1, 2, 3 and 6 can run in parallel today. Track 4
needs a node. Track 5 cannot start until its gate lands.

| #   | Track                                      | Tickets                                                                                                                                              | Parallel rule                                                          |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | The engine (receiver)                      | BOOP-521, BOOP-522, BOOP-523, BOOP-524, BOOP-525, BOOP-526, BOOP-527, BOOP-528, BOOP-529, BOOP-530, BOOP-531                                         | Serial inside the track; see the critical path                         |
| 2   | The console (ui, web-admin, web-tenant)    | BOOP-539, BOOP-540, BOOP-541, BOOP-542, BOOP-546, BOOP-547, BOOP-548, BOOP-549, BOOP-550, BOOP-551, BOOP-552, BOOP-553, BOOP-554, BOOP-555, BOOP-556 | Parallel-safe with tracks 1, 3, 4, 5; one OpenAPI file at a time       |
| 3   | The a11y gate (ci, ui)                     | BOOP-543, BOOP-544, BOOP-545                                                                                                                         | Interleaves with any track; the harness grows with every new primitive |
| 4   | Isolation (infra, runner, ci)              | BOOP-566, BOOP-567, BOOP-568                                                                                                                         | Independent of the engine; one cluster, so one session at a time       |
| 5   | The data model (receiver)                  | BOOP-559, BOOP-560, BOOP-561, BOOP-562, BOOP-563                                                                                                     | Serial inside the track; every migration is one PR                     |
| 6   | The credential boundary (receiver, runner) | BOOP-564, BOOP-565                                                                                                                                   | Parallel-safe with tracks 2, 3, 4; after the profile schema            |
| 7   | The factory's runners (runner, receiver)   | BOOP-569, BOOP-570, BOOP-571, BOOP-572, BOOP-573, BOOP-574, BOOP-575                                                                                 | Gated: the dispatch path first, the foreman after the coders           |

---

## Waves

A wave is a set of tickets that may all be in flight at once. The
next wave starts when the current one's gate is met. The gates are
observable, not a feeling.

### Wave 0 — measurement and the live defects

Nothing in this wave has a blocker. It is the cheapest parallelism in
the plan, and two of its tickets fix defects that are in shipped code
today.

- [x] BOOP-521 — the DBOS spike: ten checks, one artifact
- [x] BOOP-543 — the six translucent focus rings, measured at 1.86:1
      to 2.61:1 against a 3:1 requirement
- [x] BOOP-544 — the WCAG measurement gates run against the product,
      not against a fixture built to fail
- [x] BOOP-545 — the retrospective rollup says "pattern", not "theme"
- [ ] BOOP-566 — the `gvisor` RuntimeClass and a node that accepts the
      shim. The RuntimeClass, the node selection, the overhead ceiling
      and the install path landed (#1259); the node itself did not, so
      the ticket is open
- [x] BOOP-532 — the frozen-input digests are indexed, so a run can be
      found by its inputs

**Gate.** The spike's artifact exists at
`docs/references/dbos-spike-results.md` with one row per
check, the observed value, and PASS or FAIL. Every number in it is
measured. The focus rings are full opacity and the a11y gates run in
CI.

**Met on 2026-11-16.** Ten of ten checks PASS, every value measured
against a local Postgres 16.14 with DBOS `v1.8.0`. The six focus
rings are full opacity, the seven `ring-2` call sites are `ring-3`, and
`check:a11y` runs the focus, state, avatar and keyboard gates over the
product's own primitives in CI. The RuntimeClass exists and renders;
the node that accepts the shim does not, and that install is a
maintainer session (see [operations.md](../operations.md#gvisor-node-install-boop-566)).

The board carries the same record. BOOP-521, BOOP-532, BOOP-538,
BOOP-543, BOOP-544 and BOOP-545 are `done`: their changes are merged
(#1256, #1257, #1258, #1088, #1254, #1255) and each issue carries a
comment naming the pull request and the validation that ran.

The three gVisor tickets are `in-progress`, not `done`. Their code
landed (#1259, #1260, #1261) and the manifests, the flag and the
script are in the repository, but their exit criteria did not run: no
node accepts the shim yet, so the install and the measurement it
produces stay a maintainer session. A ticket is `done` when its exit
criterion ran, not when its code merged.

**Updated 2026-11-20.** The measurement apparatus is now delivered:
BOOP-568 is `done`, and its dated artifact is
`docs/references/2026-11-19-gvisor-compat-results.md`. The measured
verdict is **FAIL**, which is a valid script output, not a tooling
failure: every probe pod stayed in `ContainerCreating`, because no node
accepts the shim. The cluster's arm64 nodes run a 16K-page kernel
(`getconf PAGE_SIZE` reports 16384 there, 4096 on the x86-64 node);
gVisor's arm64 build supports 4K and 64K granules, so the shim aborts at
startup. The install was rolled back, the node label removed, and
`BOOP_RUNNER_ISOLATION` stays `0`.

BOOP-566 and BOOP-567 therefore stay `in-progress`. BOOP-567's code
side is complete and CI-verified — the flag is boot-read, defaults off,
stamps `runtimeClassName` only when on, and has a written retirement
criterion — but the setup-manifest and credential-boundary checks need
a running sandbox and were UNVERIFIED in the 2026-11-19 run. Unblocking
the node needs a 4K-page node image or a dedicated sandbox pool; the
install path now says to check the host page size first
([operations.md](../operations.md#gvisor-node-install-boop-566)). Closing the
measurement ticket does not mean gVisor is enabled or safe to roll out.

### Wave 1 — the foundations

Nine tickets that may run in parallel, because they touch different
files and different tables. Two of them wait on wave 0: the
credential boundary waits on the profile schema, and the two gVisor
tickets wait on the node.

- [x] BOOP-522 — the run identity and migration 63
- [x] BOOP-523 — the DBOS client wiring and the `orchestrator_dbos`
      flag
- [x] BOOP-524 — `ReviewIntent` and the shared submit service
- [x] BOOP-535 — the definition schema and its contract test
- [x] BOOP-536 — the durable event log
- [x] BOOP-538 — the profile schema and one profile
- [x] BOOP-552 — the criterion vocabulary and the tenant's threshold
      bounds
- [x] BOOP-553 — the theme model and its three states
- [x] BOOP-564 — the narrowed per-Job token (after BOOP-538)
- [ ] BOOP-567 — the gVisor runtime class flag (after BOOP-566). The
      flag, the Job spec and the retirement criterion landed (#1260);
      the credential-boundary criterion is BOOP-564's work and the
      node-dependent run is BOOP-566's node
- [x] BOOP-568 — the gVisor compatibility script (after BOOP-566). The
      script, the ceilings and the CI self-test landed (#1261); the
      node-dependent run happened on 2026-11-19 and its dated artifact
      landed with a measured FAIL

**Gate.** The identity format is in, the profile schema is in, the
definition schema is in and its contract test passes, and the
submit service resolves an intent for all six paths with the flag
off.

**Started on 2026-11-16.** BOOP-538 landed: the `profiles` table, one
profile (`review`, reproducing today's behaviour exactly), the
receiver's resolution of it, and the profile's deadline and resource
class overriding the Job builder's defaults.

BOOP-522 landed the same day: the run id is the identity
`boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`, a bounded, hashed name
that carries the runner profile's name (the facet), the tenant and
the attempt. The `runs` table gained `workflow_id`, `facet` and
`attempt` (migration 63), the `-r{N}` name suffix is gone, and the
reconciler and the coalescing path read the Job's annotations and
labels instead of a name prefix. The name's length is `38 + len(facet)`,
52 characters at its longest, which is eleven under the Kubernetes Job
name cap the old format could reach past.

BOOP-553 landed the same day: a theme is a product area, with three
states (proposed, confirmed, archived) and only a confirmed theme
carrying knowledge. A theme the tenant wrote is confirmed on creation;
the foreman's proposal waits under the console's "Needs confirmation"
band until the tenant confirms it or renames it and confirms it. A
rename moves the theme's name and nothing else: the work grouped under
the old name keeps it, which is why the entries are rows and not a
count. The receiver lands the table, the five routes and the store;
the console lands the Knowledge page and the theme list primitive.

BOOP-552 landed the same day: the criterion vocabulary is a closed list
the platform owns — `ticket-completion`, `code-correctness`,
`change-clarity`, `context-readiness`, `review-coverage`,
`finding-severity` — and every dimension carries the engine's
evaluation contract: what it reads and what a met answer means. The
tenant may change a criterion's question and its threshold (between
0.5 and 0.95, with 0.8 as the default a criterion inherits); the
dimension, the stage structure and a platform-owned criterion's wording
are the platform's. The console has the acceptance strip, and
`ADR-WORKFLOW-B-04`'s open question 4 is answered and the ADR amended.

**One adjustment, made the same day.** The ticket puts the bounds in
"the API's description of the criterion", and the criterion's shapes
(`Criterion` and `CriterionOverride`) were added to the spec for it.
The spec's own lint rule then refused them: a component schema that
nothing references is dead weight, and no path carries a criterion yet.
The criterion's API shape belongs to the goal endpoints that carry it
(BOOP-551), so BOOP-552 ships the vocabulary, the bounds and the
console's strip, and the two API shapes land with BOOP-551. The
cross-language check moved with it: the runner's contract test now
reads the styleguide's dimension table, which is the console-side
mirror of the engine's list, and it will check the API's enum too when
BOOP-551 lands.

BOOP-536 landed the same day: the receiver records every delivery it
accepts. `webhook_events` holds one row per delivery, and the delivery
id is the primary key and the dedupe key, so a redelivery after a
receiver restart is a redelivery rather than a first-time event. The
in-memory ring is the fast path in front of the table, the payload is
the short-lived part (seven days, capped at 64 KiB) and the row has a
window of its own (ninety days), which bounds a row per delivery
without shortening either horizon the row has to cover: the dedupe's
and the graph importer's. A delivery whose handler failed stays
retryable: the row's outcome says how the handler finished, and only a
finished one is a duplicate. The claim that records the row is atomic,
so two concurrent deliveries of the same id cannot both do the work.
The event types the receiver acts on are one list, and each has a rule
that reads its subject out of the payload; the two are checked against
each other in both directions, and the routing table's rows will be
checked against the same list when it lands (BOOP-562).

BOOP-535 landed the same day: `workflows/` holds the definitions, one
YAML document per workflow named after its id, and `workflows/README.md`
is the schema's own README: the full field list and the split between
the receiver's fields and the runner's. The schema is executable too:
`apps/runner/src/lib/definition.schema.ts` holds the zod shapes and the
rules that hold across a document, the contract test
(`apps/runner/src/lib/definition.contract.test.ts`) validates every
definition in the repository, and
`apps/receiver/internal/workflow/definition.go` reads the receiver's
half. The threshold default of 0.8 lives in the runner's threshold table
(`apps/runner/src/lib/decisions/policy.ts`), not in the schema. The
reference document is `workflows/examples/reference-review.yaml`: the
platform's first real definition (the PR Review workflow) is BOOP-534's
file, so the example keeps the schema honest until then. The runner
gained one dependency for it (`yaml` 2.9.1, pinned).

BOOP-524 landed the same day: one `ReviewIntent` and one submit
service for the six Job-creation paths. Three resolvers turn a
delivery, an on-demand request or a prior run into an intent; one
submit service creates the Job and keeps the ordering every path had
(the runs row, the Lease, the Job). The predicate gates are one named
step, and the review number is resolved once, from the coordinate.

BOOP-523 landed the same day: `apps/receiver/internal/workflow` owns
the DBOS context now — the system database URL, the application name,
the pinned version (`phase1`), the `dbos` schema, the health probe
and the drain. The receiver creates the context after the store and
before the HTTP server starts, refuses to boot without a system
database URL, and proves at boot that the system tables are in the
receiver's own database. The flag is `BOOP_ORCHESTRATOR_DBOS=1`, off
by default, and it is an environment variable rather than a
`feature_flags` row: that table has no platform scope. The plan
calls the flag `orchestrator_dbos`; the variable carries the
receiver's `BOOP_` prefix like every other setting. The rest of the
wave is open.

### Wave 2 — the identity's dependents, and the console's vocabulary

The identity's dependents cannot land before the identity, because
they change the same table. The console's vocabulary work lands here
because it is independent of the engine and the console is what the
tenant sees.

- [x] BOOP-539 — the run status grows `queued` and `parked`
- [x] BOOP-559 — the run anchors to a subject
- [x] BOOP-533 — the runner-side interpreter
- [ ] BOOP-537 — the `issues` trigger
- [x] BOOP-540 — the live timeline's three-valued contract (#1050, PR #1477)
- [x] BOOP-541 — the operator queue
- [x] BOOP-546 — the run's own life as a strip (#1056, PR #1481)
- [x] BOOP-547 — the runs feed keeps a queued run in view
- [ ] BOOP-548 — the profile is a named thing on the run
- [ ] BOOP-549 — the ticket ledger and the adoption flow
- [ ] BOOP-555 — the knowledge entry and its provenance
- [ ] BOOP-562 — the routing table
- [x] BOOP-565 — autofix as its own profile

**Gate.** The console can say "Waiting" for a queued run and a parked
one, and the operator can see what is queued and how long it has
waited. The admin filter derives its options from the shared label
map, so the two words for one state are gone.

### Wave 3 — the engine turns on

- [x] BOOP-525 — the review workflow submits the Job, waits and
      reconciles
- [x] BOOP-526 — the six ingress paths enqueue (#1036, PR #1478)
- [ ] BOOP-534 — the PR Review definition, judged on ticket completion
      and code correctness
- [ ] BOOP-560 — the ticket is a first-class object
- [ ] BOOP-570 — a runner can ask the receiver to start a workflow
- [ ] BOOP-551 — the goal and the initiative
- [ ] BOOP-561 — the link graph

**Gate.** One review runs end to end through the workflow with the
flag on in staging, and the receiver survives a restart between the
Job create and the terminal POST.

### Wave 4 — the engine settles

- [x] BOOP-527 — the terminal POST wakes the workflow (#1037, PR #1480)
- [x] BOOP-528 — one owner per transition: the reconciler and the
      Lease (#1038, PR #1488)
- [x] BOOP-529 — the workflow state projected into the stage timeline (#1039, PR #1487)
- [x] BOOP-530 — the DBOS configuration in the Deployment (#1040, PR #1486)
- [ ] BOOP-556 — the acceptance result and the merge record
- [ ] BOOP-554 — the plan model and the foreman's durable plan
- [ ] BOOP-563 — the tenant's routing and threshold bounds

**Gate.** The flag has been on for a week with no divergence between
the DBOS timeline and the console, and the flag's retirement
criterion is written down in `docs/operations.md`.

### Wave 5 — the factory's runners

The epic `BOOP-569` and its six children. This is the brief's
scenario, and it is the last wave because it needs the engine, the
profile schema, the routing table, the credential boundary and the
dispatch path.

- [ ] BOOP-571 — the triage runner
- [ ] BOOP-572 — the planning runner
- [ ] BOOP-573 — the coding runner
- [ ] BOOP-574 — the coding foreman
- [ ] BOOP-575 — the learning runner
- [ ] BOOP-550 — the console epic closes with its six children

**Gate.** The brief's scenario runs end to end: issue, triage, plan,
dispatch, code, pull request, review, feedback, merge, learn.

### Wave 6 — the record

- [x] BOOP-531 — the documentation pass (#1041)

**Gate.** `docs/receiver.md`, `docs/runner.md`, `docs/secrets.md` and
`docs/workflow-contract.md` describe what the code does, and the
claims guard passes.

---

## Critical path

The engine, because everything after it measures from a workflow that
exists:

`BOOP-521 -> BOOP-523 -> BOOP-525 -> BOOP-527 -> BOOP-528 -> BOOP-531`

- **BOOP-521 first.** The spike is the first place the DBOS SDK is
  used, so API churn is discovered in wave 0 rather than inside the
  receiver. Its check 0 decides D1 and check 6 decides the
  factory-wide dispatch question.
- **BOOP-523 before BOOP-525.** The workflow needs a context to run
  in.
- **BOOP-525 before BOOP-527.** The completion bridge sends to a
  workflow that is parked on a `Recv`.
- **BOOP-528 after BOOP-527.** The reconciler's role changes only
  once there is one owner for the terminal transition.
- **BOOP-531 last.** The docs describe what the code does, so they
  come after the code.

Two more chains run alongside it and are just as long:

`BOOP-522 -> BOOP-559 -> BOOP-561` — the identity, the anchor, the
graph.

`BOOP-535 -> BOOP-533 -> BOOP-534 -> BOOP-556` — the definition
schema, the interpreter, the PR Review definition, the acceptance
result.

And the chain that decides the factory's shape:

`BOOP-521 -> BOOP-570 -> BOOP-574` — the spike's check 6, the
dispatch path, the foreman.

---

## Migration ledger

Migrations are ordered and additive, and a landed migration is never
edited. Each PR takes one migration and the next number. The ledger
below is the planned order; if a ticket lands out of order, it takes
the next free number and this ledger is corrected in the same commit.

| Number | Ticket                 | Change                                                                                                           |
| ------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 61     | BOOP-532               | the frozen-input digests are indexed                                                                             |
| 62     | BOOP-538               | the profiles table                                                                                               |
| 63     | BOOP-522               | `runs.workflow_id`, `runs.facet`, `runs.attempt`                                                                 |
| 64     | BOOP-536               | the event log table (`webhook_events`)                                                                           |
| 65     | BOOP-553               | the themes table (`themes`, `theme_entries`)                                                                     |
| 66     | BOOP-539 with BOOP-547 | `runs.enqueued_at`, nullable `runs.started_at`, the feed's ordering index                                        |
| 67     | BOOP-564, BOOP-565     | narrowed installation tokens and the `review-autofix` profile                                                    |
| 68     | BOOP-559               | `runs.anchor_type`, `runs.anchor_ref`, `runs.pr_number` becomes nullable                                         |
| 69     | #1369 (BOOP-1369)      | `concern_bundles` and `concern_bundle_skills` tables (contract-centered review)                                  |
| 70     | #1370 (BOOP-1370)      | `tier_skill_quotas.max_skills_per_review` renamed to `max_packets_per_review`                                    |
| 71     | #1452 (BOOP-551)       | `tenants.max_concurrent_reviews` and active-run / pending-review concurrency indexes                             |
| 72     | #1367                  | `runs.stack_vector`, `runs.stack_root_key`, `runs.stale*`, and `pr_pending_reviews.ancestor_delta_json`/`reason` |
| 73+    | BOOP-560, 561, 562     | planned: `tickets`, `edges`, and routing tables (shifted past v72 as #1369, #1370, #1452, and #1367 landed)      |

**The ledger was renumbered on 2026-11-16.** Two tickets landed
before BOOP-522, so the numbers moved: BOOP-532 took 61 (it is wave 0) and BOOP-538 took 62, and every row below them moved down by
one. The rule is the ledger's own: a ticket that lands out of order
takes the next free number and the table is corrected in the same
commit.

**BOOP-539 and BOOP-547 are one slice.** BOOP-539 adds the word
"Queued" to the console, but the feed sorts on `started_at` and a
queued run has none. Ship BOOP-539 without BOOP-547 and the word
appears only on a run detail page you need the id for. They land in
one PR, one migration (number 66, the next free). `waiting_on` is
deferred: neither ticket defines a writer or tenant visibility for
it, and the console's parked sub-line is status-based.

**BOOP-559 after BOOP-522.** The anchor's reference feeds the
identity's hash, so the anchor cannot be recorded before the
identity it is part of.

**The ledger was renumbered again on 2026-11-17.** BOOP-536 landed in
wave 1 while BOOP-559 and BOOP-539 are wave 2, so the event log took
the next free number (64) and every row below it moved down one. The
rule is the ledger's own: a ticket that lands out of order takes the
next free number and the table is corrected in the same commit.

**And again the same day.** BOOP-553 landed in wave 1 with the themes
table, so it took 65 and the rows below it moved down one more.

**And once more on 2026-11-18.** BOOP-564 and BOOP-565 landed as one PR
with the profile-token migration, so they took 67 and BOOP-559 — the
next migration in sequence — takes 68. Every row below it moved down
one more, by the ledger's own rule.

---

## Cross-track hazards

Same file means sequence. These are the collisions that turn a
parallel wave into a conflict.

- `apps/receiver/internal/store/runs.go` — BOOP-522, BOOP-539,
  BOOP-547, BOOP-559 and BOOP-529 all change it. The order is 522,
  then 559, then 539 with 547.
- `apps/receiver/internal/store/migrations.go` — one migration per
  PR. Two migration tickets never open at once.
- `apps/api/openapi.yaml` — BOOP-539, BOOP-546, BOOP-549, BOOP-552,
  BOOP-554, BOOP-555, BOOP-556, BOOP-560, BOOP-561, BOOP-562 and
  BOOP-564 all add to it. Two console tickets touching it are
  sequential, and each regenerates both client and receiver types in
  the same commit.
- `packages/ui/src/tokens.source.ts` — BOOP-539 writes the two new
  status pairs and BOOP-542 re-issues the styleguide against them.
  BOOP-539 first.
- `packages/ui/src/run-status-badge/` — BOOP-539 adds the states,
  BOOP-540 changes the poller's contract beside it, BOOP-541 and
  BOOP-548 read it.
- `apps/web-admin/src/app/runs/` — BOOP-541 adds the queue route,
  BOOP-546 adds the strip and BOOP-548 adds the badge to the same
  directory.
- `apps/receiver/internal/webhook/handler.go` — BOOP-526, BOOP-536,
  BOOP-537 and BOOP-559 all change the event switch.
- The a11y harness — BOOP-543 and BOOP-544 own it, and every new
  console primitive adds a control to it. BOOP-543 and BOOP-544
  first, or the new primitives ship unguarded.
- `packages/ui` primitives keep their name, their props and their
  `data-testid` across a restyle, and the e2e suite asserts on those
  ids as if they were an API. A console ticket that moves an id is
  its own PR.

---

## Parallelism rules

1. One worktree and one session per ticket, per the orchestrator
   skill.
2. Same file means sequence, per the collision table above.
3. Cross-surface contracts (Job env vars, API shapes, fixtures) update
   both sides in the same commit.
4. The Next column holds at most six tickets and is refilled one at a
   time in critical-path order; To Do means considered, not chosen.
5. Gated work never dispatches: no runner ticket before the dispatch
   path, no routing row before a profile exists, no gVisor rollout
   before the overhead ceiling is measured.
6. The cluster is live. Inspect read-only. No `kubectl apply` without
   an explicit request, and the gVisor node work is a maintainer-run
   session.

---

## Verification

Per ticket, from the change-discipline validation matrix. Per wave,
the gate above.

| Wave | Verification                                                                                                                                                                                       |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `make -C apps/receiver test` for the spike; `pnpm typecheck && pnpm lint`; `cd packages/ui && bun test src && bun scripts/check-theme.ts`; the claims guard                                        |
| 1    | `make -C apps/receiver test`, `make -C apps/receiver vet`, `make -C apps/receiver api-drift` where the OpenAPI shape changed; `pnpm typecheck && pnpm lint`; `pnpm test`; `pnpm format:docs:check` |
| 2    | the workspace gates, plus `cd packages/ui && bun test src` for the two new status pairs, plus `pnpm test:e2e` for the badge labels, the new route and the strip                                    |
| 3    | the workspace gates, plus `make -C apps/receiver test` for the workflow and the ingress, plus `pnpm test:e2e`                                                                                      |
| 4    | the workspace gates, plus `make -C apps/receiver test`, plus a maintainer-run staging session with the flag on                                                                                     |
| 5    | the workspace gates, plus `make -C apps/runner test` for each new runner                                                                                                                           |
| 6    | `pnpm format:docs:check` and `.github/scripts/ci-docs-claims-guard.sh`                                                                                                                             |

**The generated files.** `types.gen.ts`, `types.gen.go` and the other
generated files are never hand-edited. They regenerate in the same
commit as the source change, and `make -C apps/receiver api-drift` is
the gate.

---

## What is deliberately not scheduled

Named so nobody mistakes them for forgotten.

- **The gVisor rollout.** The RuntimeClass, the node and the
  compatibility script are scheduled. Turning it on for real reviews
  is not: it waits for the measured overhead to be under the ceiling,
  and for an explicit request.
- **The App permission ceiling.** Adding a coding permission makes
  every installation re-accept the App's scopes. That is a decision
  with a cost attached, not a ticket, and it is `BOOP-564`'s to
  surface rather than to settle.
- **The coding trust envelope.** Branch policy, approval gates and
  cost caps for an N-runner fleet. `BOOP-573` and `BOOP-574` each
  open with a decision round, because a runner that writes code
  without a recorded envelope is the thing the factory must not
  ship.
- **The merge token's scope, and what happens when branch protection
  refuses a merge.** The foreman merges; the scope is not settled.
- **How the foreman matches a ticket to a theme.** The theme model
  and the proposal flow are scheduled; the matching is not.
- **The initiative tree's depth.** One level today.
- **The operator MCP tool servers.** Adopted in principle, gated on
  standalone operation, and a cluster change nobody has requested.
- **The criterion dimension vocabulary beyond the two the platform
  ships.** `BOOP-552` records the bounds; a custom dimension reaching
  the engine is not scheduled.
- **A rewrite of the console.** The console's entity model is
  review-shaped, and the factory's entity is a process. The console
  architecture records that as the one thing worth changing, and the
  fix is the anchor and the graph, not a new console.

---

## Maintenance

This plan changes when the board changes, not on a schedule:

- After each merge: tick the wave, refill Next, mark the edge
  satisfied.
- When a gate lands (an ADR answer, a decision round, a measured
  number): unblock the chain in the same commit that records the
  decision.
- When the board and this plan disagree: the board wins, and a
  correction commit lands the same day. A plan that drifts from the
  board is the plan's bug, per `docs/plans/README.md`.

---

## References

- `docs/references/2026-11-16-orchestration-plan.md` — the working
  plan, the settled decisions, the spike checks, the phase shape
- `docs/references/2026-11-16-factory-architecture.md` — the
  end-state system design
- `docs/references/2026-11-16-console-architecture.md` — the
  console's information architecture and the design review
- `docs/references/2026-11-16-factory-decisions.md` — the five
  decisions the brief settled
- `docs/adrs/ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md`
  through `ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md`
- `docs/adrs/ADR-SECURITY-B-01-sandboxed-runner-jobs.2026-11-16.md`
- `docs/agents/change-discipline.md`, `docs/agents/ticket-discipline.md`
- The Kaneo BOOP board, epic `BOOP-520`
