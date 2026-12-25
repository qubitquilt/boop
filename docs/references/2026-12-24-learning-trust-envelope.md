# Learning trust envelope

> Settled 2026-12-24 in the maintainer decision round for ticket
> #1085 ("runner — the learning runner accumulates product knowledge
> under a theme"), recorded here as a short note after those
> decisions. This note complements the coding envelope in
> `2026-12-24-coding-trust-envelope.md` (#1083) and the coding
> foreman envelope in
> `2026-12-24-coding-foreman-trust-envelope.md` (#1084), whose
> profile, definition, and store patterns the learning runner
> follows. No separate approval round was held for the learning
> runner; the decisions below are the maintainer's picks from the
> #1085 decision cards.

## Decisions

### 1. Read-only profile scope

The `learning` profile reads commits, issues, and pull requests. It
writes no code and pushes nothing: its per-Job token carries read
permissions only, scoped to the one repository. The only writes a
learning run makes are knowledge entries in the receiver store,
posted back under the run's own credentials. There is no
`workflow:dispatch` scope and no GitHub write of any kind.
Unattributed or unmeasured claims are not recorded (decision 4).

### 2. Push trigger: per-push, base branch only

The learning runner's trigger is a commit against the base branch:
one learning run per push to the base branch, learning from the
push's head commit. Merge commits learn through the pull request
they landed. A direct push to the base branch with no linked pull
request or ticket is still recorded, with its commit and run
provenance, but carries no impact claims: an impact claim needs
pull-request or ticket evidence behind it.

The GitHub App's push-event subscription is an App-side setting
outside this repository. Its state is **UNCONFIRMED** at the time of
this record: the maintainer did not confirm it, and enabling or
confirming it is an external prerequisite for the trigger to fire
in production. It does not block the #1085 implementation.

### 3. Themes: ticket first, confirmed only

A knowledge entry lands under a confirmed theme only; a theme the
tenant has not confirmed holds no entries. Theme resolution prefers
the linked ticket's adopted theme (`ticket.theme_id` wins); when the
ticket names no theme, the runner token-matches confirmed tenant
themes only, following the planning runner's theme-match precedent.
The existing `RecordThemeEntry` store method gains the same
confirmed-state guard inside #1085, with a test: today it records
entries under a theme in any state.

### 4. Attribution floor and goal measurement

Every entry carries provenance: the theme, the entry text, the run
it came from, the ticket it came from or the commit it came from
(with the pull-request reference when one is present), when it was
learned, and the runner's confidence. An entry with no run behind
it is not recorded.

Progress against goals and initiatives is measured against a
goal's criteria and recorded only when the entry's ticket links to
a goal carrying criteria. With no linked goal or no criteria,
goal progress is omitted from the entry rather than estimated.

### 5. Context assembly: receiver env-stamping

There are no new runner-facing read endpoints. The receiver's
dispatch executor stamps the learning run's context into its Job
environment from store rows at dispatch — the commit, the linked
pull request, the linked tickets, the tenant's confirmed themes,
the linked goal with its criteria, and the linked runs' verdicts.
#1085 owns the receiver side of this contract, following the
coding-foreman branch's env-stamping pattern. The runner gathers
the diff and pull-request context from GitHub under its read-only
token.

### 6. Sequencing: after the coding foreman lands

#1085 implements after #1084 (PR #1540) merges. Its migration is
numbered after the foreman's — v82 — with no renumbering of either
side. The coding-foreman profile, dispatch executor, and
env-stamping pattern this ticket builds on land first.

## Consequences for #1085

- A `learning` profile row seeded by migration v82, read-only as in
  decision 1, with no dispatch scope.
- A `learning` workflow definition whose trigger is a push to the
  base branch, passing the definition schema contract test.
- Receiver support for the push event end to end: webhook
  vocabulary, routing to the `learning` profile, and a base-branch
  filter, so only pushes to the base branch dispatch a run.
- Learning stages that gather the head commit's diff, linked pull
  request, and linked tickets; resolve the theme per decision 3;
  refuse unattributed claims and unmeasured goal progress; and post
  knowledge entries that the receiver stores durably, readable by
  the tenant.
- The `RecordThemeEntry` confirmed-state guard (decision 3).

## References

- #1085 — the learning runner ticket, whose exit criterion this
  record settles the trust decisions for.
- `2026-12-24-coding-trust-envelope.md` (#1083) and
  `2026-12-24-coding-foreman-trust-envelope.md` (#1084) — the
  envelopes this note follows and builds on.
- [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
  §5 (the factory flow: push to main feeds the learning runner)
  and §8 (the learning runner's output).
- [`2026-11-16-console-architecture.md`](./2026-11-16-console-architecture.md)
  §3.9 (knowledge entries and their provenance).
