# BoopPr Handoff Discipline

How work moves between sessions and agents without losing its
context. A handoff is a contract: the next reader owes the work
nothing, and the handoff owes the next reader everything.

The documents:
[ticket-discipline](./ticket-discipline.md) covers what to write
down _before_ work exists; this covers what to write down when work
_changes hands_.

## When a handoff document is warranted

Reach for a handoff when work stops mid-flight and another session
— or the same session after compaction — will resume it. The signs:

- An investigation reached a diagnosis but the fix is not started.
- A plan has steps done and steps remaining, with findings from the
  done ones.
- A session ran long enough that its early context is at risk.

Do **not** write one when the ticket already says it. A ticket in
`to-do` with a complete exit criterion needs no handoff — the
ticket _is_ the handoff. A plan in
[docs/plans/](../plans/README.md) that covers the remaining steps
needs no second document. Write the handoff only for what exists
nowhere else.

## What a handoff document contains

Keep it to one screen. Six sections, in this order:

```markdown
# Handoff: <one-line task>

## State

<Done, in progress, blocked. One line each.>

## Where it stands

<Files touched, with what change; the branch or PR; the last
verified-green validation and what it covered.>

## What is next

<The next concrete action, then the ones after. Numbered.>

## Decisions already made

<Product calls settled, with where they were settled (ticket,
conversation) — so the next session does not reopen them.>

## Open questions

<What genuinely needs the maintainer, and why.>

## Links

<Ticket id, PR, plan, retro — the BOOP-NNN join key, same as
anywhere else.>
```

State, not history. A handoff that narrates the journey makes the
next reader reconstruct it; one that states where things are lets
them start.

## Where a handoff document lives

- **Ticket-scoped** — paste it into the ticket issue as a comment,
  or into the PR description under the Ticket section. The board
  is where the next session looks first.
- **Session-scoped** (an investigation, a survey, a question) —
  `docs/plans/` if it becomes a plan, otherwise nowhere: a
  session's own handoff tool (compaction, session fork) is the
  right place, not the repo. The repo keeps durable contracts, not
  working notes.

## Sessions and worktrees

A session asked to pick up work in a checkout whose branch already
carries an open PR or uncommitted changes that are not its own
moves into a new worktree first, on explicit request or after
asking. Two sessions editing one checkout is how a diff becomes
two interleaved tasks; the worktree keeps each session's diff
theirs alone. `apps/k8s/overlays/pugquilt/` changes always get
their own worktree — they route to `@qubit-quilt-agent` through
CODEOWNERS and land separately.

When a session is created to resolve a ticket, the agent links the
ticket to the session in OpenChamber (session.link) as soon as the
id is known. The link is session tooling, not repo content — but
do it every time, so the user can follow the work from the board
side.

## Resuming

A session resuming from a handoff re-reads, in order:

1. The handoff document or ticket comment it was given.
2. The ticket (exit criterion, surfaces).
3. [change-discipline.md](./change-discipline.md) — same as any
   edit.
4. The owning docs for each surface it touches.

The handoff's "Decisions already made" are load-bearing: re-litigating
a settled call without new information is the failure mode the
section exists to prevent. "Open questions" are the only things
that go back to the maintainer.
