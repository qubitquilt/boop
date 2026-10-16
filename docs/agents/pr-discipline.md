# BoopPr Pull Request Discipline

A PR is the mergeable unit. One ticket slice, one coherent diff,
a report of what ran and what did not.

This is the third leg after
[change-discipline.md](./change-discipline.md) (the edit) and
[ticket-discipline.md](./ticket-discipline.md) (the planned work):
the PR is where the exit criterion is proven and the validation
report is written. The template lives at
[`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md)
and GitHub loads it automatically; the guide below explains each
part.

## What a PR contains

One PR delivers one ticket slice end to end, including rollback,
cleanup, generated files, and the doc updates that change-discipline
requires. A ticket can span several PRs (a long refactor or a
multi-phase epic slice); a PR should never span several tickets. If a
diff carries two exit criteria, it is two PRs.

## Title and subject

The PR title is a Conventional Commit subject, because squash merges
make it the merge commit's subject (the house norm — recent merges
like `feat(receiver,web-admin): repo-scoped feature flags with admin
CRUD (BOOP-354) (#510)`).

- `type(scope): summary` — types from history: `feat`, `fix`,
  `refactor`, `ci`, `docs`, `chore`, `test`, `perf`.
- Scope names every surface touched, comma-separated:
  `fix(runner,receiver):`, `feat(receiver,runner,web-tenant):`.
  One scope or none for repo-wide work: `docs:`, `chore(deps):`.
- The summary states the outcome, not the chore.
- Ticket id in parentheses at the end when the work belongs to one:
  `(BOOP-354)`. Omit it for commit-sized work with no ticket —
  history keeps both forms, e.g. `fix(runner,receiver): address PR
#513 follow-ups (F1-F4, O3)`.
- GitHub appends `(#PR)` on squash merge. Do not add it yourself.

## Ticket referencing — the join key

The `BOOP-NNN` id is how a change is traced from board to merge.
Reference it consistently or the trace breaks at the weakest link:

| Artifact       | Convention                                                                    | From history                                                                 |
| -------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| PR title       | `(BOOP-NNN)` at the end                                                       | `… admin CRUD (BOOP-354)`                                                    |
| PR body        | `Closes BOOP-NNN` / `Part of BOOP-NNN` / `None`                               | the template's Ticket section                                                |
| Commit subject | `(BOOP-NNN)` at the end                                                       | `refactor(runner): split reconcileSummary's ledger and synthesis (BOOP-346)` |
| Commit body    | Cite the ticket when the reasoning lives there                                | BOOP-354's migration-numbering note                                          |
| Docs           | Bare `BOOP-NNN` in a sentence; full Kaneo URL when the reference is the point | `docs/deployment.md`, the plan files                                         |
| Follow-ups     | The new ticket's Source cites the PR and finding id                           | `BOOP-438 review rounds 3 (F1) on qubitquilt/boop#480`                       |

Every commit in a ticket's series carries the id — BOOP-346 landed
as a dozen commits, each ending `(BOOP-346)`. A commit with no id
either belongs to no ticket (fine, say what it belongs to — a PR
number works) or lost its reference (a bug).

The GitHub issue mirror means `Closes BOOP-NNN` in a PR body can
close the mirrored issue; keep the Kaneo status column in sync
manually — closing the mirror does not move the board.

## Commit body

For anything beyond a trivial subject, the body carries the load.
The house shape, from landed commits:

```markdown
<subject>

<What and why, in short paragraphs. The mechanism and the reason.>

<Findings addressed, when closing a review:>

- F1: what changed and where
- O3: what changed and where

Declined, with reasons: <finding or suggestion, and why it stands>

Validated: <exact suites and commands, with outcomes —
"runner suite 1554 pass", "make -C apps/receiver test (all packages,
against Postgres)", "both codegen targets regenerate byte-identically">

Not covered: <what was deliberately not run — cluster verification,
CI-runner e2e — and why>
```

"Validated" is not decoration — the root AGENTS.md requires stating
the validation, the surfaces touched, and anything deliberately not
covered so a reviewer does not reconstruct it from the diff. The
commit body is where that report survives the squash.

Declining a review finding with a reason is expected and respected
here — see the "Declined, with reasons" entries in PR #510's landed
history. Silence on a finding is the only wrong answer.

## Review loop

BoopPr reviews its own PRs (`@BoopPr review` on a comment, reaction
mode). The loop that history shows:

1. The review posts findings with ids (`F1`, `O3`, …).
2. Follow-up commits close findings in batches, subject naming the
   PR: `fix(runner,receiver): address PR #513 follow-ups (F1-F4, O3)`,
   body listing what each id got.
3. A finding can be declined — in the commit body, with the reason.
4. A follow-up that itself changes behavior re-runs the same focused
   validation the original ran.

## Body anatomy

The template sections mirror what every PR owes a reviewer:

- **Summary** — the mechanism and motivation, not the file list.
- **Ticket** — `Closes` / `Part of` / `None`. Never ambiguous.
- **What changed** — surfaces, both sides of every cross-surface
  contract, generated files, migrations, secrets (all four places or
  "no secret").
- **Validation** — exact commands that ran, and explicit
  **Not covered**. Take these from the
  [validation matrix](./change-discipline.md#validation-matrix);
  the report names what ran, not a generic "tests pass".
- **Notes for review** — settled product decisions (with where they
  were settled), declined findings with reasons, where to look first.

## Before opening

- [ ] One ticket slice; a second exit criterion means a second PR.
- [ ] Title is a Conventional Commit subject with the right scopes
      and the ticket id.
- [ ] Generated files regenerated in this diff, not after review.
- [ ] Docs whose truth changed updated in the same PR
      (`receiver.md`, `runner.md`, `secrets.md`, the
      change-impact map).
- [ ] Product decisions settled before the code, per the root
      AGENTS.md — never inside the diff.
- [ ] Validation report written: what ran, what did not, why.
- [ ] Changes under `apps/k8s/overlays/pugquilt/` know they route to
      `@qubit-quilt-agent` through CODEOWNERS.
- [ ] The Kaneo ticket status reflects reality (`in-review` once
      the PR is open).
