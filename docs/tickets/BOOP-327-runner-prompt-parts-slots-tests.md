# BOOP-327: runner — sibling tests for prompt_parts.ts and slots.ts

## Goal

Give `src/lib/prompt_parts.ts` and `src/lib/slots.ts` the sibling
`*.test.ts` the one-test-per-module pattern promises, so
`docs/runner.md`'s coverage claim is true without a two-gap
caveat.

## Background

The 2026-09-17 Boop review of qubitquilt/boop#233 found the
runner.md claim ("every module under `src/lib/` carries a sibling
`*.test.ts` (60+ test files)") false on both halves: the suite
holds 45 `*.test.ts` files (36 under `src/`, 9 under `scripts/`),
and these two modules have no sibling test and are imported by no
test file. Their only coverage is indirect:

- `stripFrontmatter` (`prompt_parts.ts`) is exercised via the
  experts/ste-lint suites that consume it.
- slots wiring is exercised only through `index.test.ts`'s
  `run()` path.

The doc has been corrected to name the gap (commit `96d26ac`);
this ticket closes the gap instead of documenting it.

## Scope

1. `src/lib/prompt_parts.test.ts` — `stripFrontmatter`:
   frontmatter present/absent, empty body, empty frontmatter,
   delimiters inside the body, trailing-newline shapes. Positive
   cases pin the exact stripped output.
2. `src/lib/slots.test.ts` — whatever `slots.ts` exports
   (mapping/invariants currently pinned only via the `run()` path
   in `index.test.ts`); move or mirror the load-bearing cases so
   a slots regression fails here first.
3. Flip the `docs/runner.md` caveat: after these land, the
   "except `prompt_parts.ts` and `slots.ts`" clauses go away and
   the sibling claim covers every module again (count goes 45 → 47).

## Non-goals

- No behavior change in either module.
- No backfill of the `scripts/` test inventory.

## Acceptance

- `bun test` (and `make test-node` parity) pass with the two new
  files.
- Every module under `src/lib/` has a sibling `*.test.ts`
  (checkable with a one-liner find loop).
- `docs/runner.md` states the true count with no gap clause.

## Related

- BOOP-323 (consolidates sibling test-gap findings at review
  time — different problem: that one is about the review tool's
  output, this one is about the runner's own coverage).
