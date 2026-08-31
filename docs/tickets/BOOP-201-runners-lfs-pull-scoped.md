# BOOP-201: runners — scope LFS pull to diff paths

## Goal

The full `git lfs pull` from BOOP-200 wastes bandwidth on every
review. Run `git lfs ls-files --` against the diff range first,
then fetch only those paths with `git lfs pull --include=<path>`
in parallel.

## Sub-tickets

- 201a: add `lfsPathsFromDiff(repoDir, range)` in
  `apps/runner/src/lib/lfs.ts`. Reads the diff range
  (`baseSha..headSha`), filters to paths present in
  `git lfs ls-files`, and returns the unique set.
- 201b: replace the unconditional `git lfs pull` in
  `apps/runner/src/lib/git.ts` with the parallel-scoped
  version. Cap concurrent fetches at four to avoid hammering
  GitHub's LFS endpoint. If the scoped list is empty, skip the
  pull entirely (and log a debug line).
- 201c: fall back to a full `git lfs pull` only when
  `lfsPathsFromDiff` returns an error — for example, when
  `git lfs` is not installed in the runner image. Log a warning
  so the operator notices.

## Files

- `apps/runner/src/lib/lfs.ts` (new)
- `apps/runner/src/lib/git.ts`
- `apps/runner/src/lib/git.test.ts` (add coverage for the
  scoped pull)
- `apps/runner/src/lib/lfs.test.ts` (new; covers the filter
  logic)

## Exit criterion

A review against a 15 GB LFS monorepo transfers under 100 MB of
LFS data when the diff touches fewer than ten LFS paths. Measure
with `git lfs logs` or with bytes-sent on the runner pod's
network interface. A diff with no LFS paths performs zero LFS
network calls.

## Depends on

- BOOP-200

## Stack slot

02.