# BoopPr — Agent Docs Index

One-screen guide to `docs/agents/`. Each document has a job;
reach for the one that matches the moment.

Read order for a new session: [change-discipline.md](./change-discipline.md)
first — every source change starts there — then the one that matches
what you are about to do.

| Doc                                                  | Read when                                                                            | One line                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [change-discipline.md](./change-discipline.md)       | Before any source edit                                                               | Surfaces, cross-surface contracts, generated files, the validation matrix. Always-on; the root [AGENTS.md](../../AGENTS.md) points here.                       |
| [ticket-discipline.md](./ticket-discipline.md)       | Before creating board work                                                           | When work becomes a ticket, ticket anatomy, fields, linking.                                                                                                   |
| [ticket-template.md](./ticket-template.md)           | At ticket-creation time                                                              | The fill-in form for the anatomy above.                                                                                                                        |
| [pr-discipline.md](./pr-discipline.md)               | Before committing / opening a PR                                                     | Commit and PR title conventions, the ticket join key, the review loop. Template: [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md). |
| [docs/adrs/README.md](../adrs/README.md) (ADR)       | Before settling a product decision                                                   | Architecture Decision Records: durable decision records (`NAMING.md`, `TEMPLATE.md`). Not plans; not tickets. Supersede `docs/plans/` decision logs.           |
| [handoff-discipline.md](./handoff-discipline.md)     | Handing work to another session / agent                                              | Worktrees, session linking, handoff docs vs plans.                                                                                                             |
| [release-discipline.md](./release-discipline.md)     | After merge, at ticket closeout                                                      | The closeout ritual, post-release verification, follow-up tickets.                                                                                             |
| [release-runbook.md](../release-runbook.md)          | Cutting / shipping / rolling back a release                                          | The canonical staged-batch procedure: gates, dispatch, verification, failure exits.                                                                            |
| [speed-discipline.md](./speed-discipline.md)         | Before adding a test, workflow, build stage, or deploy step                          | Speed is foundational: budgets, the flagging rule, known violations.                                                                                           |
| [public-docs-mintlify.md](./public-docs-mintlify.md) | Before touching, validating, connecting, or publishing the public Mintlify docs site | Unpublished maintainer automation: per-commit validation, monorepo path, previews, custom-domain DNS. Public content lives in `public-docs/`.                  |

## How the docs relate

- The **ticket** states what and why, plus the exit criterion that
  gates merge. The **plan** (`docs/plans/`) states how, and never
  replaces the exit criterion. The **PR** proves the exit criterion
  and reports the validation. The **retro** (`docs/retros/`) records
  what happened, and its findings feed back as new tickets.
- The **exit criterion** is where ticket-discipline and
  change-discipline meet: it names validation from the
  [validation matrix](./change-discipline.md#validation-matrix).
- The **`BOOP-NNN` id** is the join key across all of them — board,
  commit, PR, plan, retro, docs.
- Rules live in exactly one doc. When a second doc needs them, it
  links, never restates — that is how this directory stays
  contradiction-free.

## Ownership

These docs describe process, and they change when the process
changes. A rule change lands in the doc in the same commit that
changes the practice, same as `docs/receiver.md` and
`docs/runner.md`. See the root AGENTS.md "Correctness Invariants".
