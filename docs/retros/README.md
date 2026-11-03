# BoopPr Retrospectives

Post-hoc reviews of BoopPr runs. Each retro captures what BoopPr
saw, what got fixed, what slipped through, and any contract or
process changes implied.

A retro is not a ticket. Tickets on the Kaneo BOOP board
describe work that is planned or in flight; retros describe a
_past_ BoopPr interaction whose outcome is now part of the
project's record.

## File naming

`YYYY-MM-DD-pr<N>-<short-sha>.md`

- `YYYY-MM-DD` is the date BoopPr posted the review (UTC).
- `pr<N>` is the PR number (`pr221` for `qubitquilt/boop#221`).
- `<short-sha>` is the PR's head SHA, first 7 chars.

When the head SHA is unavailable (e.g. a re-review of an older
PR), drop the `<short-sha>` segment but keep the date so the
file remains sortable.

## Index

| Date       | PR                                                                 | SHA       | Run duration | Confidence            | Findings (B/F/O) | Notes                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------ | --------- | ------------ | --------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-08-31 | [qubitquilt/boop#221](https://github.com/qubitquilt/boop/pull/221) | `7031b93` | 940 s        | low (narrator failed) | 2 / 5 / 2        | LFS install guard + pullLfsAll guard, allSettled in pullLfsPaths, ENOENT-only setup fallback, intra-step retry, Dockerfile Ruby symlink, prompt-section ordering. See [2026-08-31-pr221-7031b93.md](./2026-08-31-pr221-7031b93.md). |

## Benchmark evaluation

The ReviewBench evaluation is a separate evidence bundle, not a BoopPr review
retro. Each offline evaluation uses a sibling `bench-eval-<run-stamp>/` directory
beside this `retros/` directory, with its own `RETRO.md` and run artifacts. Use the
run's UTC start time in `YYYYMMDD-HHMMSS` form (for example, `20261102-150555`)
for `<run-stamp>` so sibling bundles sort chronologically. The
[2026-11-02 run and analysis](../bench-eval-20261102-150555/RETRO.md) is the first
entry.

## When to write a retro

- A BoopPr review surfaces a blocking finding that the author
  addresses in a follow-up commit (the review was load-bearing).
- The runner hits a known failure mode (LLM outage, parser
  miss, K8s admission rejection) and the recovery path works
  but the operator wants the timeline on record.
- A reviewer (human or AI) takes issue with how BoopPr
  classified, phrased, or scoped a finding — write the retro
  so the lens pool / prompt contract can be tightened later.
- A re-review on the same PR produces materially different
  output (signals drift in the lens file, prompt, or upstream
  model).

## What a retro owes back to the board

A retro is not the end of the loop. The board's landed tickets
show the pattern (BOOP-346's Source cites the `2026-09-16 retro`):
each retro's findings turn into work or turn into rules.

- **A finding worth fixing gets a ticket**, with the retro as its
  Source: `"2026-08-31 retro F1"`. A retro row full of findings
  with no tickets is a backlog nobody will read again.
- **A contract or process change lands in the owning doc**, in
  the same commit that the retro lands: change-discipline for
  surface or validation rules, ticket-discipline for process
  rules, `docs/skills.md` or the lens files for review-quality
  rules. The retro records what prompted the change; the doc
  states the rule.
- **A drift finding feeds the lens pool** — a lens-file or prompt
  gap belongs in the lens file's own follow-up, not only in the
  retro's prose.

Rules and anatomy for the tickets themselves:
[ticket-discipline](../agents/ticket-discipline.md) and
[ticket-template](../agents/ticket-template.md).
