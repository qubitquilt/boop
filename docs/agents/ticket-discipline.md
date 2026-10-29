# BoopPr Ticket Discipline

Write tickets that a stranger — or an agent with fresh context — can
pick up and build without a conversation.

This is the ticket counterpart to
[change-discipline.md](./change-discipline.md). Change discipline
governs the edit; ticket discipline governs the unit of planned work.
The two meet in the **exit criterion**: a ticket is not done until the
validation that change-discipline requires for its surfaces has run.

Tickets live on the Kaneo BOOP board
(`https://kaneo.qubitquilt.dev`, project key `BOOP`). Use the `kaneo`
CLI to create and edit them; run `kaneo context` first and confirm the
workspace is _Qubit Quilt_ and the project is `BOOP`. Descriptions are
Markdown — pass long text with `-F <file>` or `-F -`.
[ticket-template.md](./ticket-template.md) is the fill-in version of
everything below.

## When a ticket exists — and when it does not

| Work                                                                                                                        | Ticket?                                                                                  | Example from the board                             |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A bug fix or small feature, one PR, clear on sight                                                                          | No. Commit with a Conventional Commit message; reference the PR or run that surfaced it. | `fix(runner,receiver): address PR #513 follow-ups` |
| Work that needs a decision recorded _before_ building, spans review, or will not land in the same session it was thought of | Yes.                                                                                     | BOOP-346                                           |
| A multi-PR effort with an ordering between its parts                                                                        | An epic plus one child ticket per independently mergeable slice.                         | BOOP-296 → BOOP-297…BOOP-335                       |
| A record of something that already happened                                                                                 | No. That is a [retro](../retros/README.md) or a docs change, not a ticket.               | —                                                  |

Rules of thumb:

- **One exit criterion, one PR when possible.** If a ticket needs a
  phase plan to explain its build order, it is probably two tickets.
- **Do not ticket what the diff says.** "Add field X to config.ts" is
  a commit. "The validator loop should bound retry storms" is a
  ticket — it names behavior and an observable outcome.
- **A product decision gets settled before the ticket is written,**
  not inside it. Per the root AGENTS.md, decisions two reasonable
  people could disagree about go to the maintainer first; the ticket
  records the settled call, not the debate.
- **Search before creating.** `kaneo search "<phrase>" --type tasks`
  and `kaneo task list -p BOOP --open`. The board has 350+ tickets;
  the competitive backlog alone spans BOOP-297–375. A duplicate is
  worse than no ticket because two agents can pick up both.

## Ticket anatomy

Every ticket body uses these sections, in this order. The board's
landed tickets (BOOP-297, BOOP-320, BOOP-346) follow exactly this
shape — match it.

```markdown
## What and why

Two or three sentences. The behavior change, and what it fixes or
unlocks. Name real files and symbols — the ticket is the reader's
entry point into the code.

## Why it matters (only when there is evidence)

The incident, retro, or review round that motivates the work. Cite
the PR number, retro file, or ticket. Omit the section for
self-evident work; do not pad.

## Exit criterion

The observable state that gates "done", written so someone can
check it without asking. Name the surfaces and the validation from
the change-discipline matrix that proves it.

## Surfaces

Bullet list of files or components, from the surfaces table in the
root AGENTS.md. This is where cross-surface contracts get caught —
if the change touches a Job env var or an OpenAPI schema, both sides
of the contract appear here or the ticket is not ready.

## Source

Where the ticket came from: a review finding (`PR #480 F1`), a
retro (`2026-09-16 retro`), a competitor gap (`CodeRabbit 9.2 (C1)`),
an audit wave, or the maintainer. Never blank.
```

Title conventions, from the board's own history:

- Scope prefix when it helps: `runner — …`, `infra — …`,
  `[Tier 1] …`, `[Tier 2] …` for the competitive backlog.
- The title states the outcome, not the task list.
  "Split reconcileSummary: ledger accumulation and synthesis splice
  out of the walk body" — not "refactor summary_reconcile.ts".

## Fields

- **Project** `BOOP`, always. The workspace holds QQW, HI, and GEN
  too; this repo's work does not go there.
- **Status** follows `to-do → in-progress → in-review → done`.
  Move it when work starts — a stale `to-do` on in-flight work hides
  it from anyone planning around it.
- **Priority** `medium` is the default. `high`/`urgent` means
  something is broken for users or blocks other tickets; the board's
  norm is medium — do not escalate for attention.
- **Parent** the epic, for backlog children (BOOP-296 and its
  tiers). Standalone tickets stay unparented.
- **Labels, due dates, assignees** stay sparse — the board uses
  almost none. Do not invent a taxonomy the board does not keep.

## Linking

The ticket id is the join key across every surface:

- **Commit messages** — Conventional Commits with the id in parens,
  matching history: `feat(receiver): … (BOOP-354)`,
  `docs: record the CI cache server (BOOP-352)`.
- **PR titles** — same shape: `refactor(runner): split
reconcileSummary's ledger and synthesis (BOOP-346)`.
- **Docs references** — a bare `BOOP-NNN` inside a sentence; a full
  Kaneo URL when the reference is the point (see the plan files'
  header links). Deep docs that cite a ticket as evidence keep the
  bare form.
- **GitHub mirror** — the board mirrors each ticket to a GitHub
  issue automatically, seconds after creation. Do not create a
  second issue by hand; if the mirror is missing, that is an
  integration problem to raise, not to patch with a duplicate.
- **Plans** — when a ticket (or phase) needs a how, write a plan in
  [docs/plans/](../plans/README.md) and link it from the ticket
  description. The plan never replaces the exit criterion; see the
  plans README for the split.
- **PRs and commits** — the full referencing table, with examples
  from landed history, is in
  [pr-discipline.md](./pr-discipline.md).

When a session in OpenChamber is created to resolve a ticket, the
agent links the ticket to the session so the user can follow along.
That link is recorded in the session tooling, not in this repo.

## Ticket ↔ change-discipline contract

The exit criterion is where the two documents meet. Write it as:

1. The observable behavior or state, in the user's or operator's
   terms.
2. The surfaces it lands on (from the anatomy above).
3. The validation that proves it — taken from the
   [validation matrix](./change-discipline.md#validation-matrix),
   not invented: "pinned by the existing suite
   (`summary_reconcile.test.ts`, `workflow-stages.test.ts`)" or
   "`make -C apps/runner test` plus `make -C apps/receiver
api-drift`".

A ticket whose exit criterion says only "done when implemented" is
not ready. A ticket that names generated files, migrations, secrets,
or cross-surface contracts in its Surfaces but not in its exit
criterion is not ready either — those are exactly the risks
change-discipline exists to catch, and the ticket is where they get
an owner before any code exists.

## Creating a ticket

Reach for [ticket-template.md](./ticket-template.md) first — it is
this section as a fill-in file, ready for `-F`.

```sh
kaneo context                                  # confirm workspace + project
kaneo search "<key phrase>" --type tasks       # duplicate check
kaneo task list -p BOOP --open | head          # recent open work
kaneo task create "receiver — <outcome>" -p BOOP --priority medium \
  -F <description-file>
kaneo task view BOOP-<N>                       # verify the mirror + body
```

Write the description to a file first. Tickets built from a one-line
`-d` flag read like it. After creation, verify the body rendered and
the GitHub mirror appeared; fix the ticket, not the next reader's
assumptions.

## Closing the loop

- Move the ticket to `done` when the exit criterion — including its
  validation — actually ran, not when the PR merged. Report what ran
  and what did not, same as change-discipline's completion standard.
- If building the ticket changed its truth (the exit criterion was
  wrong, a surface was missed), edit the ticket and note why in a
  comment. A ticket that silently drifts from the work is the plan
  problem from the plans README, in miniature.
- If the work surfaced a follow-up, that follow-up gets its own
  ticket with this one as its Source — not a checklist appended to a
  ticket already in review.
