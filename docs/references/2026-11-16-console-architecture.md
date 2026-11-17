# Console architecture: the factory in the browser

> Status: planning record, 2026-11-16. Companion to
> [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
> and
> [`2026-11-16-orchestration-plan.md`](./2026-11-16-orchestration-plan.md).
>
> Records the information architecture and the flows for the three web
> surfaces once the factory lands. The design contract in
> [`docs/design/`](../design/README.md) stays the source of truth for what
> ships; this is the record of what the factory makes necessary.
>
> Settled by the maintainer on 2026-11-16: the tenant console reads
> "Queued" and "Parked" through a second label layer rather than the
> operator's wire vocabulary; the operator queue is its own `/queue`
> route; the durable lifecycle log shows as a strip on the run detail in
> both consoles; the seven console tickets land end to end, receiver
> included; the **tenant writes goals, initiatives and themes in the
> console**; and a theme may also arrive as a proposal from the foreman
> that the tenant confirms or renames.

---

## 0. What actually changes

The console today models a **run**: a Job that starts, runs, and ends.
Four things break that model.

1. **The run's life gets longer and gets states.** A workflow can sit
   queued behind a sibling in the same repo, park on an external event
   for hours or days, rewind to a checkpoint, halt on an exhausted retry
   budget, or fork into a child. The console has no word for any of
   these.
2. **A run gains a second axis.** The durable event log (BOOP-536)
   records the run's _own_ story: received, routed, enqueued, job
   submitted, parked, terminal, completed. That is a different axis
   from the agent's stages inside the Job, which is what the timeline
   shows today.
3. **There is a layer above the run.** A goal, its machine-checkable
   acceptance criteria, the foreman's plan, the tickets, the merge. None
   of these exist in the data model or the console today.
4. **A verdict stops being one number.** A review carries acceptance
   criteria, each with its own question, its own answer and its own
   confidence. "The change delivers what the ticket asked for" and "the
   change is correct" are two different questions with two different
   answers.

The console therefore gains three entity families and rewrites one
surface's spine. It does not get a new visual language. The violet and
mint identity, the token layer and the shadcn registry are already
right; they get more states, not a new look.

---

## 1. The entity model

```
Workspace
│
├─ Goal ─────────────────────────── NEW  what the tenant wants
│  ├─ Initiative ────────────────── NEW  a goal that groups goals
│  ├─ Acceptance criterion ─────── NEW  machine-checkable, one answer
│  ├─ Plan ─────────────────────── NEW  the foreman's durable plan
│  │  └─ Plan item ─────────────── NEW  one unit of work
│  └─ Ticket ────────────────────── NEW  the anchor a review is measured against
│
├─ Theme ────────────────────────── NEW  a product area, cross-cutting
│  └─ Knowledge entry ───────────── NEW  what Boop learned, with provenance
│
├─ Pull request ─────────────────── (today)
│  ├─ Review / run ──────────────── (today)
│  │  ├─ Acceptance result ──────── NEW  one criterion's answer
│  │  ├─ Finding ───────────────── (today)
│  │  └─ Lifecycle event ────────── NEW  the run's own story
│  └─ Merge record ──────────────── NEW  who merged it, on which criteria
│
└─ Runner profile ───────────────── NEW  what a runner may do
```

### 1.1 The new entities, one at a time

| Entity                   | What it is                                                                                                                                               | Where it comes from                                | First appears |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------- |
| **Goal**                 | What the tenant wants, with acceptance criteria that a machine can check                                                                                 | The tenant writes it, or the platform templates it | Phase 2       |
| **Initiative**           | A goal that groups goals. The goal hierarchy the learning runner reports progress against                                                                | The tenant                                         | Phase 2       |
| **Acceptance criterion** | One machine-checkable question about a change, with a threshold                                                                                          | The goal, or the definition's default              | Phase 2       |
| **Plan**                 | The foreman's grouping of work into thematic units, held durably in the receiver because a pod death must not lose it                                    | The foreman runner                                 | Phase 2       |
| **Plan item**            | One unit of work inside a plan: a ticket, a branch, a PR                                                                                                 | The foreman runner                                 | Phase 2       |
| **Ticket**               | A GitHub issue, a Linear issue, or an authored work item. Frozen with the other review inputs and the anchor for one acceptance level                    | The `issues` webhook (BOOP-537), or authored       | Phase 1b      |
| **Theme**                | A product area, shared by the foreman and the learning runner. The foreman groups work into themes; the learning runner accumulates knowledge under them | The foreman; the learning runner                   | Phase 2       |
| **Knowledge entry**      | One thing Boop learned about a theme, with provenance: the run, the ticket and the date it came from                                                     | The learning runner                                | Phase 2       |
| **Acceptance result**    | One criterion's answer on one review: the noul answer, the confidence, met or not met, and the evidence                                                  | The runner's decisions client                      | Phase 2       |
| **Merge record**         | Who merged a PR, which criteria it passed, and what happened when branch protection refused                                                              | The foreman                                        | Phase 2       |
| **Runner profile**       | Token permissions, repo scope, tool set, engine, deadline, resource class                                                                                | Receiver configuration                             | Phase 1c      |
| **Workflow definition**  | Versioned YAML: goal, criteria, checkpoints, stages, retry, deliverables                                                                                 | The repo, under `workflows/`                       | Phase 1d      |
| **Workflow instance**    | One run of a definition. Queued, running, parked, halted, completed, failed                                                                              | The orchestrator                                   | Phase 1a      |
| **Lifecycle event**      | The run's own story, durably recorded with a subject and a payload                                                                                       | The receiver                                       | Phase 1b      |

### 1.2 Two axes on one screen

A review has two histories and the console must stop merging them.

```
  the run's own life            the agent's work inside the Job
  ────────────────────          ─────────────────────────────
  received                      handshake
  routed                        fetch
  enqueued                      sniff
  job submitted                 summary
  parked                        inlines
  terminal                      fix
  completed                     cleanup
```

The first is the **lifecycle strip**. The second is the **stage trace**
that exists today. They are rendered on one screen, one above the other,
and they are never interleaved into a single list: a reader asking "why
is this review taking an hour" wants the first, and a reader asking
"what did Boop actually look at" wants the second.

---

## 2. Which surface owns what

| Entity                        | Tenant console                         | Admin console           | Marketing site          |
| ----------------------------- | -------------------------------------- | ----------------------- | ----------------------- |
| Goal, Initiative              | full: write, read                      | read                    | narrative               |
| Acceptance criterion          | read, and the goal's author sets them  | read                    | narrative               |
| Plan, Plan item               | read                                   | read                    | —                       |
| Ticket                        | full                                   | read                    | —                       |
| Theme, Knowledge entry        | full                                   | read                    | —                       |
| Pull request, Review, Finding | full                                   | full                    | the hero's real comment |
| Acceptance result             | read                                   | read                    | —                       |
| Merge record                  | read                                   | read                    | —                       |
| Runner profile                | the enabled set, read only             | full                    | —                       |
| Workflow definition           | the name and version of the one in use | full                    | —                       |
| Workflow instance             | its workspace's, tenant-facing subset  | full                    | —                       |
| Lifecycle event               | waypoints only, no payload             | full, payload disclosed | —                       |
| Queue                         | its workspace's wait times             | full                    | —                       |

The rule from `ADR-WORKFLOW-B-02` holds: the public surface owns
interaction semantics, the private store owns durable publication, and
the console reads a projection. Nothing above is a second truth.

---

## 3. The tenant console

### 3.1 Information architecture

```
PRIMARY
  Overview            what needs me
  Goals               what we want, and how close we are
  Tickets             the work items, adopted and not
  Pull requests       the review queue
  Reviews             the run feed, operator drill-down
  Knowledge           themes and what Boop learned
  Reports             by model, by skill, by user, by repo
  Billing             plan, usage, invoices

WORKSPACE
  Settings            persona, models, skills, budget, runner, setup,
                      secrets, repos, members
  Runners             which runner profiles this workspace may use
  Audit log
```

The count goes from five primary items to eight. That is the cost of
the factory, and it buys three destinations that have no home today.

**What did not move.** The PR stays the review hub. The October 2026
decision ("the PR is the entity") still holds: a developer looks at a
PR, not at a goal. The goal is the PR's parent, and the PR hub gains a
"Serves goal" link rather than losing its own identity.

**What did not get added.** No second nav for a sub-area. The settings
sub-nav stays a sub-nav, and the ticket ledger is not a second nav
either: it is a top-level destination because a ticket can arrive from
GitHub with no goal attached, and that arrival has to land somewhere.

### 3.2 What the tenant authors

Three surfaces in the tenant console create things. Everything else
reads.

| Form                                    | Creates                                  | Where                                |
| --------------------------------------- | ---------------------------------------- | ------------------------------------ |
| New goal                                | A goal with its acceptance criteria      | Goals > New goal                     |
| New initiative                          | An initiative, optionally under a parent | Goals > Initiatives > New initiative |
| New theme, or confirming a proposed one | A product area                           | Knowledge > Themes                   |

#### The goal form

```
Title            [required]
Initiative       [optional]   Acme Platform >
Goal             [optional]   Why this matters. One or two sentences.
Deadline         [optional]   7d >

Acceptance criteria
  This is what Boop checks the work against. Two come by default.

  [x] Ticket completion    "Does the change deliver what the ticket asked for?"
                            Threshold 0.80                       [Remove]
  [x] Code correctness     "Is the change correct and safe?"
                            Threshold 0.80                       [Remove]
  + Add a criterion

[Create goal]
```

- The two default criteria are the platform's. The tenant may rewrite
  the question, change the threshold inside the platform's bounds, or
  remove one. The **dimension** behind each criterion is platform-fixed:
  the tenant picks which questions get asked, not how the engine
  evaluates them.
- A goal with no criteria is allowed and reads "0 of 0 criteria". A
  goal is a target, not a test.
- Before the button, one plain sentence of consequence: "A goal runs
  one review per pull request it produces, plus the planning and coding
  steps."

The flow, end to end:

```
1. The tenant writes the goal and its criteria.
2. The goal is saved in state Draft.
3. A ticket attaches to it, from GitHub or from the tenant's adoption
   strip.
4. The goal reads Active once a plan exists.
5. The tenant can edit the goal's wording and thresholds at any time.
   A criterion that already has a result keeps that result; the next
   review measures against the new wording.
```

Step 5 is the rule that keeps editing safe: **a criterion is a
question, and changing a question does not rewrite an old answer.**

#### The initiative form

```
Title            [required]
Parent           [optional]   None >
Description      [optional]
```

The tree is the tenant's. One level of nesting is enough today, and
the form does not offer a third until the tree needs one.

#### The theme form

A theme enters the console one of two ways, and both land in the same
place.

- The tenant writes one: Knowledge > Themes > New theme. A title and a
  one-line description of the product area.
- The foreman proposes one. A proposal arrives in state "Proposed"
  and sits under a "Needs confirmation" band on the Knowledge page.
  The tenant confirms it, renames it, or ignores it.

Until a theme is confirmed, the foreman does not group work into it and
the learning runner does not accumulate knowledge under it. A confirmed
theme accumulates; a proposed one waits.

### 3.3 Overview

Today: three KPI cards and the last ten runs. Tomorrow: **what needs
me**, because the factory creates three kinds of waiting that a tenant
cannot otherwise see.

```
┌ Waiting on you ───────────────────────────────────────────────┐
│ ● 2 merges need approval      ● 1 criterion failed            │
│ ● 1 ticket has no runner      ● 1 goal is blocked             │
└────────────────────────────────────────────────────────────────┘

┌ Goals in flight ──────────────────────────────────────────────┐
│ Support SSO login            ████████░░  4 of 5 criteria    │
│ Migrate billing to usage      ████░░░░░░  2 of 5 criteria    │
└────────────────────────────────────────────────────────────────┘

┌ Not adopted ──────────────────────────────────────────────────┐
│ #482 Billing invoices are wrong       no runner for issues    │
└────────────────────────────────────────────────────────────────┘
```

- **Waiting on you** leads, and it renders nothing at all when the
  list is empty. One thing leads; an empty band does not.
- **Goals in flight** is the anchor. Each row is a title, a progress
  bar over criteria met, and the count. A goal with no criteria shows
  "0 of 0 criteria" and its own status instead of an empty bar.
- **Not adopted** carries the tickets that arrived with no goal. This is
  BOOP-537's tenant-visible face: an issue the router could not send
  anywhere, named plainly.
- Cost and cap stay in the sidebar usage card. They are not an
  Overview job.

### 3.4 Goals

The goal list. One row per goal: title, the initiative it sits under,
progress, the state, and the last activity.

| State     | Means                                    |
| --------- | ---------------------------------------- |
| Draft     | written, not started                     |
| Active    | a plan exists or work is in flight       |
| Blocked   | a criterion failed and nothing is moving |
| Met       | every criterion passed                   |
| Abandoned | the tenant stopped it                    |

"Met" and "Abandoned" are tenant decisions. The console never sets
them on its own.

**Initiatives** are a second view on the same page, a tree the tenant
builds. A goal sits under an initiative or under nothing.

The page carries the two creation surfaces: **New goal** and **New
initiative**.

### 3.5 Goal detail

Five tabs, in the order the tenant reads them.

| Tab               | Content                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Progress**      | The acceptance criteria as a checklist: each criterion's question, met or not met, its answer, its confidence, and the evidence that decided it. Below it, the goal's timeline: criteria met, merges, reopens.                                |
| **Plan**          | The foreman's plan. Themes as groups, plan items as rows, each item carrying its ticket, its branch and its PR. The plan is a first-class object, not a log line, because it is what the tenant argues with when the work goes the wrong way. |
| **Tickets**       | The goal's tickets, each with its state and the PR it produced.                                                                                                                                                                               |
| **Pull requests** | The PRs this goal produced, each with its acceptance results.                                                                                                                                                                                 |
| **Knowledge**     | What the learning runner learned under this goal's themes, with provenance back to the runs.                                                                                                                                                  |

The goal's initiative sits in the header, above the title, as a link into the initiative tree.

The Progress tab's criterion list is the new object that matters most.
It is the machine-checkable version of the thing a tenant currently
asks about in a Slack thread: _did it do what I asked?_

### 3.6 Tickets

The ticket ledger, and the home for BOOP-537's `issues` event.

A ticket carries: source (`GitHub issue`, `Linear`, `Authored`), title,
body, state, the goal it serves, the theme it was matched to, the plan
item it belongs to, the PRs it produced, and the acceptance result for
the criterion that measures the change against it.

| Ticket state | Means                                           |
| ------------ | ----------------------------------------------- |
| New          | arrived, not yet looked at                      |
| Not run      | the router found no profile for this event type |
| Triaged      | the triage runner recorded an outcome           |
| Planned      | a plan item covers it                           |
| In review    | a PR is open against it                         |
| Done         | its PR merged and its criterion passed          |
| Closed       | the tenant closed it                            |

A ticket with no goal is **Not adopted** and appears on the Overview.
Adopting it is a tenant action: pick the goal, and the ticket joins that
goal's plan.

### 3.7 Pull requests

The review hub, mostly as it is today, with four additions.

1. **The acceptance strip.** The newest review's criteria results, as a
   strip under the header. Not a KPI card, not a badge: two rows, one
   per criterion, each with the question, the answer, and the
   confidence.

   ```
   Acceptance
     Ticket completion    Met       0.91   "The change delivers what the ticket asked for."
     Code correctness     Not met   0.62   "Two findings block the change."
   ```

2. **Serves goal.** A link to the goal, when the PR has one, with the
   goal's progress next to it.
3. **The merge record.** When the foreman merges, the PR hub says who
   merged it and which criteria it passed. When branch protection
   refuses, it says that, with the reason.
4. **The review tree.** A PR can have several reviews, and under the
   factory those reviews can be children of one another. The hub shows
   the flat list it shows today; the tree lives on the workflow
   instance detail and on the goal's Plan tab.

### 3.8 Reviews (the run detail)

Today: six tabs. Tomorrow: seven, and the header changes.

| Tab           | Content                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Summary**   | The tenant-safe structured summary, plus the acceptance results.                                                                                  |
| **Timeline**  | The stage trace, unchanged in meaning.                                                                                                            |
| **Findings**  | Unchanged.                                                                                                                                        |
| **Telemetry** | Unchanged.                                                                                                                                        |
| **Feedback**  | Unchanged.                                                                                                                                        |
| **History**   | The lineage. Becomes the **workflow tree**: the parent, the children, and the superseding runs.                                                   |
| **Activity**  | NEW. The lifecycle strip expanded into the full ordered event list. The tenant sees the waypoints and the timestamps; the payload is the admin's. |

The header gains the run's state in the two-layer vocabulary, the
profile that ran it, and the goal it serves.

### 3.9 Knowledge

The learning runner's output, and the newest destination in the
console.

The page has two views. **Themes** is the default. **Initiatives** is
the second, and it is the goal hierarchy with progress.

A proposed theme appears under a **Needs confirmation** band at the top
of the Themes view, above the confirmed list. The band carries two
actions: confirm, or rename and confirm. **New theme** sits beside it
for the tenant writing one from scratch.

A theme has three states: proposed, confirmed, and archived. Only a
confirmed theme carries knowledge.

A theme holds knowledge entries. An entry is one thing Boop learned,
and it always carries provenance: the run it came from, the ticket it
came from, when, and how confident the runner was.

```
┌ Themes ───────────────────────────────────────────────────────┐
│ Authentication          14 entries   last: 2 days ago         │
│ Billing semantics        6 entries   last: 9 days ago         │
│ Release process           3 entries   last: 3 weeks ago        │
└────────────────────────────────────────────────────────────────┘
```

A theme page carries: the knowledge entries, the tickets matched to
it, the PRs it produced, and the goal it serves. The tenant's question
here is "what does Boop know about my product", and the provenance is
what makes the answer checkable.

**One thing leads.** The theme list is the index and the knowledge
entries are the content. A theme page opens on the entries.

### 3.10 Reports and billing

Unchanged in job. Reports gain a **by goal** dimension, because the
factory's unit of value is the goal, not the run. Billing gains a
per-goal cost breakdown, because a tenant will ask what a goal cost.

### 3.11 Settings

Unchanged, plus two things.

- **Runners** (a new settings page, admin-gated): the runner profiles
  this workspace may use. Read-only for the tenant: the profiles are
  platform configuration, and the tenant's lever is which ones are
  enabled. The page shows each profile as a plain-language statement
  of what it may do, not a token list.

  ```
  Review              Reads the repository, posts comments and a summary.
  Review with autofix Reads the repository, posts comments, and may push
                      commits to the pull request branch.
  ```

- The settings sub-nav gains nothing. It stays a settings sub-nav.

### 3.12 Tenant flows

**Flow A: an issue arrives and nothing can run it yet.**

```
1. A GitHub issue is opened in an installed repository.
2. The receiver records the delivery in the event log (BOOP-536).
3. The router matches the event, finds no profile for `issues`
   (BOOP-537), and records the event as unroutable.
4. The ticket appears in the tenant's ledger, state "Not run".
5. The Overview shows it under Not adopted: "no runner for issues".
6. The tenant adopts it onto a goal.
```

Step 5 is the whole UI consequence of BOOP-537, and it is a state, not
an error. Nothing retries. Nothing crashes. The copy names the missing
thing.

**Flow B: a goal is pursued to a merge.**

```
1. The tenant writes a goal with acceptance criteria.
2. A ticket attaches to the goal.
3. The foreman groups the work into themes and writes a plan.
   The plan is durable in the receiver, so a pod death loses nothing.
4. Coding runners open branches and raise pull requests.
5. A review runs on each pull request. It measures the change against
   the frozen ticket anchor (acceptance level one) and against
   correctness (acceptance level two).
6. The review's two results are published to the pull request hub and
   the goal's progress.
7. The foreman merges the pull requests that met the criteria.
8. The learning runner folds what it learned into the themes.
9. The goal's progress updates.
```

The tenant watches this on four screens: Overview, Goal, Pull request,
Reviews. Each answers one question and does not try to answer the
others.

**Flow C: a review fails a criterion.**

```
1. The review publishes a "not met" result on the code-correctness
   criterion.
2. The pull request hub shows the strip with one met and one not met.
3. The goal's progress drops to 4 of 5 and the goal reads "Blocked".
4. The foreman sees the failure and dispatches a fix.
5. The new review publishes a new result. The old one stays, linked.
```

Step 5 is the part that needs the History tab to be a tree rather than
a list of rows: the second review's parent is the first.

---

## 4. The admin console

### 4.1 Information architecture

```
PRIMARY
  Tenants          the workspaces
  Runs             the run feed
  Queue            NEW  what is waiting, for whom, and for how long
  Workflows        NEW  instances and definitions
  System           health, and the isolation layer
  Metrics          platform KPIs and series
  Audit            the platform audit log
  Billing          per-tenant billing

PLATFORM
  Runners          NEW  profiles and routing
  Settings         admins
  Feature flags
  Secret rotation
  Persona preview
  Brand kit
  Retrospectives
```

Fifteen items, up from twelve. Three are new: Queue, Workflows,
Runners.

**What did not get added.** Isolation is a tab on System, not a fourth
primary item: it is cluster state, and it belongs beside health.
Routing is a tab on Runners, beside profiles: both answer "what runs
what", and splitting them would make the operator hold two ideas for
one question.

### 4.2 Queue

The operator's answer to "what is the platform doing right now, and
what is stuck". A distinct surface, not a filter on the runs feed,
because the question is different.

| Column     | Note                                                              |
| ---------- | ----------------------------------------------------------------- |
| **Waited** | How long this has been waiting. The only column that goes red.    |
| State      | Queued, Parked, Running, Halted, Unroutable. The wire vocabulary. |
| Tenant     | Links to the tenant.                                              |
| Repository | `owner/repo`.                                                     |
| Subject    | The pull request, or the issue, or the workflow name.             |
| Profile    | Which runner profile is handling it.                              |
| Run        | Links to the run.                                                 |

Two columns that look alike and are not: **waited** and **running
for**. A queued run waiting forty minutes is a problem. A running run
at forty minutes is normal. Only waited turns red.

The sort is waited, descending, so the oldest wait is the first row.
A queue that is not sorted by wait is a list.

### 4.3 Workflows

Two tabs.

**Instances.** The workflow instance feed. Each row is an instance of a
definition: the definition and version, the profile, the state, the
parent, the children, the deadline. This is where the queue's
longer-lived and child workflows live.

**Definitions.** The registry of the versioned YAML under
`workflows/`. Each definition shows: the id and version, the goal, the
criteria, the stages, the checkpoints, the profile, the deadline, and
the digest the instances froze. The digest is what proves an instance
ran against the definition the operator is looking at.

The definition view is read-only. Editing a definition is a code change
and a deploy; the console says so rather than offering an editor it
cannot make safe.

### 4.4 Runners

Two tabs: **Profiles** and **Routing**.

**Profiles** is the registry from `ADR-WORKFLOW-B-03`. Each profile
shows its name, the engine, the token permissions, the repository
scope, the tool set, the deadline and the resource class. The
credential scope is the interesting column, because that is the real
boundary: a separate image buys nothing that a token scope does not
already enforce.

**Routing** is the table from `ADR-WORKFLOW-B-04`: event, predicate,
workflow, profile, enabled. It is the platform's table. The defaults
are generated from the receiver's current event switch so the two
cannot drift.

### 4.5 Isolation

A tab on System. The gVisor RuntimeClass, the NetworkPolicy, the pod
hardening, and the per-Job token boundary. It reads the live cluster
state and says what the manifests claim, so the operator sees the
difference between "configured" and "applied".

### 4.6 Tenants

Unchanged, plus two tabs on the tenant detail: **Runners** (which
profiles this tenant has enabled) and **Routing** (which events start
which workflow, with the tenant's overrides). The tenant's overrides
stay within bounds: thresholds and enablements, never net-new stages.

### 4.7 System, Metrics, Audit, Billing

Unchanged. System gains the Isolation tab. Metrics gains queue
depth and wait-time percentiles, because those are the numbers the
factory introduces.

### 4.8 Admin flows

**Flow D: a run is stuck.**

```
1. The Queue's first row is a run that has waited 50 minutes.
2. The operator opens it. The run detail shows the lifecycle strip:
   received, routed, enqueued, and nothing after.
3. The strip names the last thing that happened and when.
4. The operator goes to the Events tab for the payload.
```

The lifecycle strip is what makes this a two-click investigation
instead of a log spelunk. That is the whole reason it goes on the run
detail rather than into a tab.

**Flow E: an event matches no profile.**

```
1. The Queue shows an "Unroutable" row.
2. The row names the event type and the tenant.
3. The operator sees the routing table has no row for it, and adds one
   when the profile exists.
```

No profile exists for `issues` yet (BOOP-537), so this row is real on
day one. It is a visible, correct state, not a failure.

---

## 5. The marketing site

The site sells one thing today: a review on your pull request. The
factory changes what the product _is_: it reads a goal, plans the
work, writes the code, reviews the result against the goal, merges it,
and learns from it.

The landing page needs one new section and one new hero. The new hero
is not a fake dashboard. It is a **goal with its criteria and its
verdict**, rendered as it appears in the product: the acceptance strip,
met and not met, with the confidence.

The site stays one route. It does not grow a nav. The existing rule
holds: show the product, not a picture of the product.

---

## 6. New shared primitives

Every one of these lives in `packages/ui` and is rendered by both
consoles, so the surfaces match by construction the way
`docs/workflow-contract.md` C9 already requires of the stage timeline.

| Primitive           | What it is                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunLifecycleStrip` | The waypoints of the run's own life, with relative timestamps. One shared component, two audiences: the tenant sees the waypoints, the admin sees the payload on disclosure. |
| `AcceptanceStrip`   | The criteria results of one review: question, answer, confidence, met or not met.                                                                                            |
| `WorkflowTree`      | The parent and children of a workflow instance. Replaces the flat lineage rows on the History tab.                                                                           |
| `CriteriaChecklist` | A goal's criteria with their results.                                                                                                                                        |
| `ProfileBadge`      | The runner profile, by display name.                                                                                                                                         |
| `PlanBoard`         | The foreman's plan: themes as groups, plan items as rows.                                                                                                                    |
| `KnowledgeEntry`    | One learned thing with its provenance.                                                                                                                                       |
| `QueueAge`          | A wait duration that turns red past a threshold. The threshold is a token, not a literal.                                                                                    |

`RunStatusBadge` gains an `audience` prop: `"operator"` (the default,
the wire vocabulary) and `"tenant"`. The tenant call sites opt in.

---

## 7. Vocabulary and token changes

### 7.1 The two label layers

| Wire        | Operator  | Tenant    | Tenant sub-line                           |
| ----------- | --------- | --------- | ----------------------------------------- |
| `pending`   | Pending   | Starting  | the review job is starting                |
| `queued`    | Queued    | Waiting   | for a free slot in `acme/repo`            |
| `running`   | Running   | Running   |                                           |
| `parked`    | Parked    | Waiting   | for the review to finish, or for approval |
| `succeeded` | Completed | Completed |                                           |
| `failed`    | Failed    | Failed    |                                           |
| `canceled`  | Canceled  | Canceled  |                                           |

The tenant filter offers the tenant words. The operator filter offers
the wire words.

**The tenant learns three words for four live states.** "Starting",
"Waiting" and "Running". Both queued and parked read **Waiting**, and
the sub-line carries the difference. The tenant's action is the same
for both: nothing now, or go and look. The operator's layer keeps all
seven distinct, because an operator's remedies differ: a queued run
waits for a slot, a parked run waits for an event.

### 7.2 New tokens

**Two new tokens, not four.** Measured against the real surfaces with
`packages/ui/src/lib/color.ts`:

| Token                 | Light                  | Dark                   | Own tint | Card | Muted |
| --------------------- | ---------------------- | ---------------------- | -------- | ---- | ----- |
| `status-queued-*`     | reuse `pending`        | reuse `pending`        | 6.03     | 6.94 | 6.23  |
| `status-parked-fg/bg` | `#3F6E8C` on `#EAF2F8` | `#7FB4D4` on `#17293A` | 4.86     | 8.37 | 8.04  |

- **Queued reuses the pending palette.** Two pre-start states that
  differ by seconds do not earn two hues. The word and the icon
  separate them, which is the system's own rule ("one hue, three
  roles"). The precedent exists: `tier-info` and `status-running-fg`
  are the same hex in both themes.
- **Parked gets its own slate.** The follow-up amber was the obvious
  candidate and it passes (4.89 on its own tint), but the follow-up
  _tier_ badge appears on the same page as the acceptance strip, and
  an amber status next to an amber finding tier reads as one signal.
  The slate reads as waiting, collides with nothing, and clears 4.5:1
  on every surface in both themes.

The contrast contract in `packages/ui/src/tokens.test.ts` gains the
parked foreground token in `TEXT_TOKENS` and the parked pair in
`BADGE_PAIRS`. Queued needs no test change at all.

### 7.3 Copy rules for the new surfaces

No emoji. No em dash or en dash in console copy. The tenant never sees
a wire value that has a plain-word equivalent, and the operator never
sees a word that hides a state.

---

## 8. Naming collisions and how they resolve

| Collision                                                                                                                                                                                                              | Resolution                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Theme.** The factory's theme is a product area. The admin's existing retrospective theme is a recurring failure pattern (`RetroTheme`: signature, subsystem, occurrence counts). Two different things with one word. | The factory keeps **theme**. The retrospective one becomes **pattern**, in display only: `/api/admin/retro-themes` keeps its path, and the admin page and its table say "Patterns". |
| **Runs vs Reviews.** The tenant nav says "Runs"; the entity is a review.                                                                                                                                               | The tenant nav says **Reviews**. The URL stays `/runs`. This was already an open item in `docs/design/tenant-ux-review.md`.                                                         |
| **Workflow vs Run.** A workflow instance and a run are 1:1 at the top level, and a workflow has children.                                                                                                              | The **run** is the tenant-facing object. The **workflow instance** is the admin-facing object, and the tenant sees its tenant-facing subset.                                        |
| **Goal vs Initiative vs Plan.** Three new nouns that read alike.                                                                                                                                                       | A goal is what the tenant wants. An initiative groups goals. A plan is the foreman's grouping of work. Each name appears in exactly one nav destination or one tab.                 |
| **Pull request state vs review state.** Two axes on the same header today, with no labels.                                                                                                                             | The PR hub labels them: **GitHub state** and **Review state**, as two separate chips with their own names. This was already an open item in the same review.                        |
| **Queue vs Runs.**                                                                                                                                                                                                     | The queue holds the waiting. The runs feed holds the done. The queue is not a filter on runs.                                                                                       |

---

## 9. Deliberately undecided

Named so nobody mistakes them for settled:

- **The criterion dimension vocabulary.** The tenant picks which
  questions get asked, but the dimension behind each criterion is
  platform-fixed. Which dimensions exist, and how a custom dimension
  reaches the engine, is open. `ADR-WORKFLOW-B-04` open question 4
  carries the threshold bounds that go with it.
- **Theme matching.** The tenant creates and confirms themes, and the
  foreman proposes them. How the foreman matches a ticket to a theme,
  and what it does with a proposal the tenant ignores, is open.
- **The initiative tree's depth.** One level of nesting is enough
  today. When it is not, and what the learning runner does with a
  deeper tree, is open.
- **Merge authority in the UI.** The foreman merges the PRs that met
  the criteria. The merge token's scope, and what the console shows
  when branch protection refuses, are open.
- **Coding trust envelope.** Branch policy, approval gates, cost caps.
  The console shows a profile's scope but does not yet let a tenant
  set one.

---

## 10. How this lands against the tickets

### 10.1 The Phase 1 console tickets

| Ticket   | Console work                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------- |
| BOOP-536 | The durable event log, receiver side.                                                                            |
| BOOP-537 | The `issues` event and the routing row that refuses it, receiver side.                                           |
| BOOP-538 | The profile schema, receiver side.                                                                               |
| BOOP-539 | The two label layers, the two new states, the token pairs, and one map behind both consoles' filters.            |
| BOOP-540 | The live refresh, interval by state, with a visible pause control.                                               |
| BOOP-541 | The `/queue` route, its table, and the waited column.                                                            |
| BOOP-542 | The design contract re-issued: `styleguide.md` revision 5, `tenant-app.md`, `admin-app.md`, the README site map. |

The console half of the receiver-side tickets is separate work, because
the receiver and the console merge independently:

| Ticket   | The console half                                                             |
| -------- | ---------------------------------------------------------------------------- |
| BOOP-546 | `RunLifecycleStrip` on the run detail in both consoles, and its endpoint.    |
| BOOP-547 | `runs.enqueued_at` and the feed ordering, so a queued run is not dropped.    |
| BOOP-548 | `ProfileBadge`, the admin registry, and the tenant's read-only Runners page. |
| BOOP-549 | The ticket ledger, the not-run state, and the adoption flow.                 |

### 10.2 The review findings that became their own tickets

| Ticket   | What                                                           |
| -------- | -------------------------------------------------------------- |
| BOOP-543 | The six translucent focus rings, measured at 1.86:1 to 2.61:1. |
| BOOP-544 | The WCAG measurement gates, which no job runs.                 |
| BOOP-545 | The retrospective rollup says "pattern", not "theme".          |

### 10.3 The Phase 2 console surfaces

Epic `BOOP-550`. The tenant's authoring surfaces are settled; their
criteria vocabulary and their thresholds are not, and the first two
children depend on the answer.

| Ticket   | What                                                         |
| -------- | ------------------------------------------------------------ |
| BOOP-551 | The goal and initiative models, and the two authoring forms  |
| BOOP-552 | The criterion vocabulary and the tenant's threshold bounds   |
| BOOP-553 | The theme model, its three states, and the proposal flow     |
| BOOP-554 | The plan model and the foreman's durable plan                |
| BOOP-555 | The knowledge entry, its provenance, and the learning output |
| BOOP-556 | The acceptance result and the merge record                   |

### 10.4 The receiver-side tickets the console reads

These carry no console work of their own, but the console's screens depend
on them, so they are listed here to keep the two maps in one place.

| Ticket   | What the console reads                                                     |
| -------- | -------------------------------------------------------------------------- |
| BOOP-559 | The run's anchor: the subject the run is about, and the PR as an attribute |
| BOOP-560 | The ticket: its state, its goal, its theme, the pull requests it produced  |
| BOOP-561 | The edges: which pull requests, commits and evaluations came out of what   |
| BOOP-562 | The routing table: what an event routes to, and what has no runner         |
| BOOP-564 | The profile's permission set, which the tenant's Runners page describes    |
| BOOP-570 | The dispatch path, which the foreman's plan depends on                     |

---

## 11. What the design review found

Reviewed 2026-11-16 against the shipped consoles, the token source, the
repo's own measurement scripts, and the reference captures in
`docs/design/assets/rebrand/`. Every number below was measured, not
estimated: contrast with `packages/ui/src/lib/color.ts`, composition
with a pixel sample of the captures.

### 11.1 Defects the redesign must not inherit

| #   | Finding                                                                            | Measured                                                                                                               | Severity |
| --- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------- |
| 1   | Six focus indicators paint `--ring` at 50% alpha                                   | **1.86:1 to 2.61:1** against their surface, needs 3:1 (WCAG 1.4.11). Full opacity passes at 3.80:1 to 7.26:1           | High     |
| 2   | One of the six is `TraceCollapsibleTrigger`                                        | every stage row and every disclosure in the timeline                                                                   | High     |
| 3   | The gates that would catch it never run                                            | `check-focus-contrast.ts`, `check-state-contrast.ts` and `check-avatar-contrast.ts` have no script entry and no CI job | High     |
| 4   | The state-contrast checker runs only against a fixture built to fail               | `e2e-codecept/state-contrast.test.mjs` runs it on `contrast-negative-control.html` and never on the product            | High     |
| 5   | The states harness holds no Trace, Collapsible or "Load more"                      | the three shapes that fail are outside the harness                                                                     | Medium   |
| 6   | The admin runs filter says "Succeeded", the badge says "Completed"                 | `apps/web-admin/src/app/runs/runs-filters.tsx:29` hardcodes the wire word                                              | Medium   |
| 7   | `KpiCard` paints a gradient                                                        | `packages/ui/src/kpi-card/index.tsx:80`                                                                                | Low      |
| 8   | `Button` is the one `transition-all` in the codebase                               | `packages/ui/src/components/ui/button.tsx:7`                                                                           | Low      |
| 9   | The reference captures carry the Next.js dev-tools badge over the sidebar user row | every app capture in `docs/design/assets/rebrand/`                                                                     | Low      |

Finding 1 and finding 6 are live bugs in shipped code, not design
proposals. They are recorded here because every new surface this
document describes sits on top of both.

### 11.2 Requirements the new surfaces carry

| Requirement                                                                          | Where                           | Criterion     |
| ------------------------------------------------------------------------------------ | ------------------------------- | ------------- |
| A focus ring at full opacity, one signature                                          | every new primitive             | 1.4.11, 2.4.7 |
| A visible "Live · Pause" control on any auto-updating view                           | run detail, queue               | 2.2.2         |
| A confidence value with a readable form and its threshold named                      | acceptance strip                | 1.4.3, 4.1.2  |
| The criterion's question never truncates; it wraps                                   | acceptance strip, narrow widths | 1.4.10        |
| A goal with no criteria renders no progress bar, and reads "0 of 0 criteria" as text | goals                           | 1.3.1, 4.1.2  |
| Rows carry `data-boop-touch` so a coarse pointer grows them to 40px                  | queue, plan board               | 2.5.5         |
| Removing a criterion names what it does to past results                              | goal form                       | 3.3.4         |
| The threshold field has a persistent label, its range, and a plain sentence          | goal form                       | 3.3.2         |

### 11.3 The review changed the design

| Change                                                 | Why                                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Queued and parked both read **Waiting** for the tenant | The tenant learns three words for four live states; the sub-line carries the difference                      |
| Two new tokens instead of four                         | Queued reuses the pending palette; parked takes a slate that collides with nothing                           |
| The wait-age threshold is amber, not red               | The styleguide's own rule: the cap turns amber, "never red, the cap is a ceiling"                            |
| "Unroutable" became "No runner"                        | Not a word a human uses. The operator queue says "No runner" and names the event type                        |
| Reviews drops out of the tenant's primary nav          | The PR hub is the destination and the run is the drill-down; keeping both at the same level contradicts that |
| The tenant's noun set is capped at four                | goal, ticket, pull request, review. Everything else is a drill-down or an operator noun                      |

### 11.4 The measurement that justifies the Overview redesign

The shipped tenant home, sampled from the reference captures:

| Theme | Ink coverage | Background share | Accent share |
| ----- | ------------ | ---------------- | ------------ |
| Light | **2.9%**     | **97.1%**        | 0.4%         |
| Dark  | 39.2%        | 60.8%            | 6.5%         |

In the dark theme, 92% of every pixel is the page canvas, so the
content is as sparse as the light one; the dark theme only looks less
empty because the canvas is darker. The light theme's page is
97.1% background and 0.4% accent: three KPI cards and one table row
floating in an empty field.

The October 2026 UX review said "a one-row feed reads as an empty
page". That was a judgment. This is the measurement. The Overview
redesign in §3.3 replaces the KPI strip with a task-shaped page, and
this is the number it is answering.

---

## References

- [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md):
  the system this console renders.
- [`2026-11-16-orchestration-plan.md`](./2026-11-16-orchestration-plan.md):
  the phases and the tickets.
- [`ADR-WORKFLOW-B-04`](../adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md):
  definitions, routing, and the runner-side split.
- [`ADR-WORKFLOW-B-03`](../adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md):
  what a profile holds.
- [`ADR-SECURITY-B-01`](../adrs/ADR-SECURITY-B-01-sandboxed-runner-jobs.2026-11-16.md):
  the isolation layer the admin's System tab reads.
- [`docs/design/`](../design/README.md): the design contract this
  document feeds.
