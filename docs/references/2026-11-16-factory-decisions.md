# Decisions carried over from the factory brief

> Planning record, 2026-11-16. The factory brief predates the ADRs and
> the planning records, and it settles five things those records
> originally listed as undecided. This record states them, with what
> each one changes and what it still leaves open.

## Why this record exists

`docs/references/2026-11-16-factory-architecture.md` §8 lists what is
"Deliberately undecided. Named so nobody mistakes them for settled".
Three of them were settled by the brief before the ADRs were written. A
record that calls a settled thing undecided is worse than no record,
because the next reader waits for a decision that already exists.

---

## D-1: Merge authority

**The brief:** "Coding Foreman merges the PRs that have met acceptance
criteria."

**The plan originally said:** "Merge authority. Whether the foreman ever
merges. Product ruling required before the runner expansion."

**Decision.** The coding foreman merges. A pull request reaches the
merge step when its review run's acceptance levels are met and no
further corrective guidance is outstanding.

**What this opens.** A merge is a GitHub write with a permission scope,
so the foreman's token needs `contents: write` on the protected branch
and it must satisfy whatever branch protection the tenant has
configured. That is a security-posture question, and it belongs with
the credential boundary in `BOOP-564`, not with this record. It is
**not** a product question any more.

**Still open.** The merge token's exact scope, and what happens when
branch protection rejects the merge. Both are the foreman's to settle
in its decision round (`BOOP-574`).

---

## D-2: Themes are shared vocabulary

**The brief:** the foreman "groups coding efforts together to execute
thematic tickets, not just single tickets", and the learning loop
creates "knowledge wells around common themes and explicit themes".

**The plan originally said:** "Thematic grouping representation. How the
foreman's multi-ticket grouping is modeled on the board."

**Decision.** A theme is a first-class concept shared by two runners.
The foreman uses it to group tickets into one piece of work. The
learning runner uses it to organise what it learns. They are the same
thing, so a theme the foreman groups by is a theme the learning runner
writes into.

**What this opens.** "Thematic" is the word the brief uses for both. It
is a better name than "epic" because it carries no implication of
hierarchy, and the brief's own framing is that these things are
"loosely coupled and linked based on organic connections developed over
time". A theme is a tag with a body of knowledge and a set of tickets,
not a parent node.

**Still open.** How a theme is created, named, and matched to tickets.
The tenant creates and confirms themes in the console (`BOOP-553`), and
the foreman may propose one. How the foreman matches a ticket to a
theme is not settled.

---

## D-3: The ticket is a first-class input

**The brief:** a review stage's exit criteria include "Is the Github
Issue/Linear ticket in the agent context?", and the review is judged on
two parts, "ticket completion and code correctness".

**The plan originally said:** nothing. The repo had no ticket concept
at all. The only occurrence of "ticket" in the tree was a false
positive on "linear interpolation".

**Decision.** A ticket is a first-class input to a review. It is
gathered into the agent's context, it is frozen with the other inputs,
and one of the two acceptance levels measures the change against it.

**What this opens.** GitHub's linked issue is available on the pull
request today. Linear is later and has no integration at all. The
ticket's text needs a home in the frozen inputs so the evaluation runs
against a fixed copy rather than a live fetch, which is the same
discipline `run_input_manifests` already applies to everything else.

**Still open.** Where the ticket reference lives in the run, and how a
Linear ticket is identified and fetched when that integration arrives.

---

## D-4: One runner image, runner types as profiles

**The brief:** "Runners are pre-built images with customizations and
enablement specific to their function (ex Review runner has GH token w/
RO access, certain agent actions are denied, etc)."

**`ADR-WORKFLOW-B-03` decides:** one image for all runner types. Runner
types are profiles, data the receiver resolves per Job. Image splits are
triggered, not scheduled.

**This is a deliberate divergence from the brief, and it should be
confirmed rather than silently held.**

**Why the divergence holds.** The brief's own example is a _credential_
and an _enablement_ difference, not a toolchain difference. The image
already carries node, git, tokenade, and the Python, Go, Java and Rust
toolchains. An image split is defence in depth; the token is the
enforcement point. The brief's parenthetical is satisfied by profiles.

**What it costs.** A runner that needs a materially different runtime, a
headless browser, or a container runtime gets its own image, and the
profile schema grows a target field. `ADR-WORKFLOW-B-03` names the
triggers.

---

## D-5: The learning runner maintains themes and goal progress

**The brief:** the learning loop gathers ticket context, gathers the
code changes, identifies "business and product impact based on the
updates", identifies "progress against larger goals/initiatives", and
creates "knowledge wells around common themes and explicit themes".

**The repo at the time:** `repo_learnings` was one row per `(tenant,
owner, repo)` with a `body` blob and a `revision` counter.
`mined_rules` (`BOOP-390`) holds per-repo mined rules. Neither is a
knowledge well, and neither has a theme.

**Decision.** The learning runner's output is not a per-repo summary.
It is themes, each holding accumulated product knowledge, plus a record
of how the recent changes moved the work against its larger goals.

**What this opens.** "Larger goals and initiatives" is a hierarchy the
repo does not have. The brief treats it as something the learning
runner _identifies progress against_, which means the goals have to
come from somewhere: the tenant's own goal setting, or something the
learning runner infers. The brief does not say, and the answer decides
whether the goal hierarchy is a product surface or an inference. The
console architecture settles it as a product surface the tenant
authors (`BOOP-551`).

---

## Consequences for the phase order

D-3 moves the ticket anchor into the definitions work, so it belongs
with `BOOP-534` (the PR Review definition) rather than as a separate
receiver change. D-1 and D-2 land in the runner expansion, because they
need the foreman to exist. D-4 needs no work; it needs a confirmation.

The learning runner's goal hierarchy (D-5) is the only one of these
that implies a new product surface, and it is the one the brief leaves
least pinned down.

---

## References

- The factory brief, 2026-11-16 (the session that produced the ADRs
  and `docs/references/2026-11-16-orchestration-plan.md`)
- `docs/references/2026-11-16-factory-architecture.md` §8, the list this
  record replaces
- `docs/adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md`
- `docs/adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md`
- `docs/plans/2026-11-16-factory-orchestration-execution-plan.md` — the
  build order this record feeds
