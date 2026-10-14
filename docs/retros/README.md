# BoopPr Retrospectives

Post-hoc reviews of BoopPr runs. Each retro captures what BoopPr
saw, what got fixed, what slipped through, and any contract or
process changes implied.

A retro is not a ticket. Tickets on the Kaneo BOOP board
describe work that is planned or in flight; retros describe a
*past* BoopPr interaction whose outcome is now part of the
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

| Date | PR | SHA | Run duration | Confidence | Findings (B/F/O) | Notes |
|---|---|---|---|---|---|---|
| 2026-08-31 | [qubitquilt/boop#221](https://github.com/qubitquilt/boop/pull/221) | `7031b93` | 940 s | low (narrator failed) | 2 / 5 / 2 | LFS install guard + pullLfsAll guard, allSettled in pullLfsPaths, ENOENT-only setup fallback, intra-step retry, Dockerfile Ruby symlink, prompt-section ordering. See [2026-08-31-pr221-7031b93.md](./2026-08-31-pr221-7031b93.md). |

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