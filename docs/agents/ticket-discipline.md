# BoopPr Ticket Discipline

Write tickets that a stranger — or an agent with fresh context — can
pick up and build without a conversation.

This is the ticket counterpart to
[change-discipline.md](./change-discipline.md). Change discipline
governs the edit; ticket discipline governs the unit of planned work.
The two meet in the **exit criterion**: a ticket is not done until the
validation that change-discipline requires for its surfaces has run.

Tickets live on the **GitHub board**: issues in `qubitquilt/boop`,
collected on [project 3 in the qubitquilt
organization](https://github.com/orgs/qubitquilt/projects/3). The issue
holds the body and the discussion; the project holds the state. Create
and edit them with `gh issue create`, `gh issue edit` and `gh project
item-edit`. Descriptions are Markdown.
[ticket-template.md](./ticket-template.md) is the fill-in version of
everything below.

The board used to be Kaneo. It was migrated on 2026-11-17 and the
Kaneo BOOP project is archived; Kaneo stays readable at
`https://kaneo.qubitquilt.dev` for history. Old tickets keep their
Kaneo id in the project field named **Kaneo**, and
[ticket-map.md](./ticket-map.md) maps every old id to its issue. New
tickets carry no Kaneo id.

## When a ticket exists — and when it does not

| Work                                                                                                                        | Ticket?                                                                                  | Example from the board                             |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A bug fix or small feature, one PR, clear on sight                                                                          | No. Commit with a Conventional Commit message; reference the PR or run that surfaced it. | `fix(runner,receiver): address PR #513 follow-ups` |
| Work that needs a decision recorded _before_ building, spans review, or will not land in the same session it was thought of | Yes.                                                                                     | #422                                               |
| A multi-PR effort with an ordering between its parts                                                                        | An epic plus one child issue per independently mergeable slice.                          | #422 → #424…#436                                   |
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
- **Search before creating.** `gh issue list --repo qubitquilt/boop
--state open --search "<phrase>"`. The board has 369 tickets; the
  competitive backlog alone spans dozens of issues. A duplicate is
  worse than no ticket because two agents can pick up both.

## Ticket anatomy

Every ticket body uses these sections, in this order. The board's
landed tickets follow exactly this shape — match it.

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

Bullet list of files or components, from the surfaces table in
the root AGENTS.md. This is where cross-surface contracts get caught —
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

The board carries five fields. Set them when you create the issue; the
issue labels repeat the same facts for anyone reading the issue list
instead of the board.

- **Status** is the board's single-select: `Todo`, `Next`,
  `In Progress`, `In Review`, `Done`, `Icebox`. Move it when work
  starts — a stale `Todo` on in-flight work hides it from anyone
  planning around it. `Done` is what the board means by done;
  `Icebox` is parked, not scheduled.
- **Priority** is a single-select: `Urgent`, `High`, `Medium`, `Low`,
  `None`. `Medium` is the default. `High` and `Urgent` mean something
  is broken for users or blocks other tickets; the board's norm is
  Medium — do not escalate for attention.
- **Area** is a multi-select naming the surfaces the ticket touches:
  `Runner`, `Receiver`, `Infra`, `CI`, `Web Tenant`, `Web Admin`,
  `Web Site`, `Benchmark`, `UI`, `CLI`, `Docs`, `Pricing`.
- **Kaneo** is a text field holding the old Kaneo id for migrated
  tickets (`BOOP-422`). Leave it empty on new tickets.
- **Assignee** and **due dates** stay sparse — the board uses almost
  none. Do not invent a taxonomy the board does not keep.

The issue itself carries a matching label set: `status:<column>`,
`priority:<level>` and one `area/<surface>` label per surface, plus
`kind/epic`, `gate/decision` and `wave/*` where they apply. The label
is what the issue list and `gh issue list --label` see, the field is
what the board groups by.

One exception: the automated weekly drift report (#876,
`.github/workflows/board-drift-guard.yaml`) carries only
`kind/drift-report`. It is a generated standing report, not a planned
board ticket, so it is deliberately exempt from the `status:*`,
`priority:*` and `area/*` label set and from the board fields; the
guard finds it by that label and replaces its body in place.

**The field and the label are two copies of one fact, and GitHub does
not keep them in step.** Setting the field leaves the label alone;
closing an issue moves the field to `Done` and leaves the label alone.
Move both, every time, or the board and the issue list disagree about
which tickets are open.

Use one helper for a status change. It takes the board option once
and derives the label from it, so the two cannot be given values that
disagree. It then rewrites the issue's whole label set in one call,
keeping every non-status label and replacing the status one:

```sh
# set_status <issue-number> "<Status option>"
set_status() {
  issue="$1"; status="$2"
  case "$status" in
    "Todo")        label="status:to-do" ;;
    "Next")        label="status:next" ;;
    "In Progress") label="status:in-progress" ;;
    "In Review")   label="status:in-review" ;;
    "Done")        label="status:done" ;;
    "Icebox")      label="status:icebox" ;;
    *) echo "set_status: unknown status '$status'" >&2; return 2 ;;
  esac
  gh project item-edit 3 --owner qubitquilt \
    --url "https://github.com/qubitquilt/boop/issues/$issue" \
    --field "Status" --value "$status" || return 1
  gh api "repos/qubitquilt/boop/issues/$issue" --method PATCH --input - <<EOF
{"labels": $(gh api "repos/qubitquilt/boop/issues/$issue" \
  --jq "[.labels[].name | select(startswith(\"status:\")|not)] + [\"$label\"]")}
EOF
}
```

Then call it with the issue number and the board option:

```sh
set_status 422 "In Progress"
```

An unknown status is rejected before anything is written, so a typo
cannot leave the field and the label disagreeing.

The label rewrite is one `PATCH` of the whole set, not a series of
removals. `gh issue edit --remove-label` fails when the label does not
exist in the repository, which under `set -e` would stop the helper
before it added the new label and leave the issue with no status
label at all. The `PATCH` cannot fail that way.

Setting the fields directly:

```sh
gh project item-edit 3 --owner qubitquilt \
  --url https://github.com/qubitquilt/boop/issues/<N> \
  --field "Status" --value "In Progress"
```

One field per invocation for a non-draft item. The by-name form above
is the normal one. The machine-readable form takes the node ids
instead, and takes the value in a typed flag rather than `--value`:

```sh
gh project item-edit --id <item-id> \
  --field-id PVTSSF_lADODajDSc4BsC3AzhqSwbU \
  --project-id PVT_kwDODajDSc4BsC3A \
  --single-select-option-id 47fc9ee4
```

`gh project item-edit` handles `Status` and `Priority`. It cannot set
the multi-select `Area` field, and it does not list that field by
name. Set `Area` through the API:

```sh
gh api graphql -f query='
mutation {
  updateProjectV2ItemFieldValue(input: {
    projectId: "PVT_kwDODajDSc4BsC3A",
    itemId: "<item-id>",
    fieldId: "PVTMSF_lADODajDSc4BsC3AzhqU9Nk",
    value: { multiSelectOptionIds: ["<option-id>"] }
  }) { projectV2Item { id } }
}'
```

The `Area` option ids are in `gh project field-list 3 --owner
qubitquilt`; find the item id with `gh project item-list 3 --owner
qubitquilt --format json`.

## Linking

The issue number is the join key across every surface:

- **Commit messages** — Conventional Commits with the issue number in
  parens, matching history: `feat(receiver): … (#512)`,
  `docs: record the CI cache server (#1130)`.
- **PR titles** — same shape: `refactor(runner): split
reconcileSummary's ledger and synthesis (#422)`.
- **PR bodies** — `Closes #NNN` closes the ticket when the PR merges.
  `Part of #NNN` for a slice of a larger ticket. `None` for
  commit-sized work.
- **Docs references** — a bare `#NNN` inside a sentence, linked to the
  issue. A migrated ticket may also be cited by its old Kaneo id;
  [ticket-map.md](./ticket-map.md) resolves it.
- **Parent and child** — a child ticket is a GitHub **sub-issue** of
  its epic (`POST /repos/qubitquilt/boop/issues/N/sub_issues`). The
  board shows a sub-issue progress field, so a parent reads as a
  slice set rather than a pile of titles.
- **Ordering between tickets** — a ticket that waits on another is a
  GitHub **dependency** (`blocked_by`), not a sentence in the body.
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
criterion is not ready either: those are exactly the risks
change-discipline exists to catch, and the ticket is where they get
an owner before any code exists.

## Creating a ticket

Reach for [ticket-template.md](./ticket-template.md) first — it is
this section as a fill-in file, ready for `-F`.

```sh
gh issue list --repo qubitquilt/boop --state open --search "<phrase>"
gh issue create --repo qubitquilt/boop \
  --title "<surface> — <outcome>" \
  --body-file <description-file> \
  --label "status:to-do" --label "priority:medium" --label "area/runner"
gh project item-add 3 --owner qubitquilt \
  --url https://github.com/qubitquilt/boop/issues/<N>
```

**Adding the issue to the board does not set its fields.** The labels
on the issue are not copied into the project fields, so a ticket added
this way has no Status and no Priority until you set them. Set them
right after the add:

```sh
gh project item-edit 3 --owner qubitquilt \
  --url https://github.com/qubitquilt/boop/issues/<N> \
  --field "Status" --value "Todo"
gh project item-edit 3 --owner qubitquilt \
  --url https://github.com/qubitquilt/boop/issues/<N> \
  --field "Priority" --value "Medium"
```

`Area` needs the API call shown in [Fields](#fields).

Write the description to a file first. Tickets built from a one-line
`--body` flag read like it. After creation, verify the body rendered,
the labels landed, the issue is on the board and the fields are set;
fix the ticket, not the next reader's assumptions.

## Closing the loop

- **Close the issue** when the exit criterion — including its
  validation — actually ran, not when the PR merged. Closing the issue
  moves the board's Status field to `Done` on its own, but it leaves
  the `status:*` label where it was. Run the helper afterwards so the
  label matches:

  ```sh
  set_status <N> "Done"
  ```

  Reopening does not move the Status field back either, so a reopened
  ticket needs the helper run against the status it is really in.
  Report what ran and what did not, same as change-discipline's
  completion standard.

- If building the ticket changed its truth (the exit criterion was
  wrong, a surface was missed), edit the ticket and note why in a
  comment. A ticket that silently drifts from the work is the plan
  problem from the plans README, in miniature.
- If the work surfaced a follow-up, that follow-up gets its own
  ticket with this one as its Source — not a checklist appended to a
  ticket already in review.
