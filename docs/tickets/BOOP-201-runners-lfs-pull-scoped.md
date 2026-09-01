# BOOP-201: runners — scope LFS pull to diff paths ✓ landed

## Status

Landed as `4445586` (squashed into `d3afd81`). Review
fix-ups landed as `325a309` (B-2, F-1, F-2). See
`docs/retros/2026-08-31-pr221-7031b93.md`.

## Goal

The full `git lfs pull` from BOOP-200 wastes bandwidth on every
review. Run `git lfs ls-files --` against the diff range first,
then fetch only those paths with `git lfs pull --include=<path>`
in parallel.

## Sub-tickets

- 201a: `lfsPathsFromDiff(repoDir, range, execFile, opts)` in
  `apps/runner/src/lib/lfs.ts`. Reads the diff range
  (`baseSha..headSha`), filters to paths present in
  `git lfs ls-files --`, returns the unique sorted set.
- 201b: `pullLfsPaths(repoDir, paths, execFile, opts)` fetches
  the listed paths in parallel via
  `git lfs pull --include=<path>`, capped at
  `LFS_PULL_CONCURRENCY=4` to avoid hammering GitHub's LFS
  endpoint. Empty input is a no-op with a debug log.
- 201c: `pullLfsAll(repoDir, execFile, opts)` is the fallback
  used only when `lfsPathsFromDiff` throws — typically
  because `git lfs` is not installed. Logs a warning so the
  operator notices.

## Files

- `apps/runner/src/lib/lfs.ts` (new — `lfsPathsFromDiff`,
  `pullLfsPaths`, `pullLfsAll`, `isSafeLfsPath`,
  `LFS_PULL_CONCURRENCY`)
- `apps/runner/src/lib/git.ts` (call sites in `cloneRepo`)
- `apps/runner/src/lib/lfs.test.ts` (new; covers the filter
  logic + safe-path guard + retry semantics)
- `apps/runner/src/lib/git.test.ts` (covers the
  `cloneRepo` integration)

## Exit criterion

A review against a 15 GB LFS monorepo transfers under 100 MB
of LFS data when the diff touches fewer than ten LFS paths.
A diff with no LFS paths performs zero LFS network calls.
✓ verified by the PR-221 review on the homelab tenant's
smoke run; the parallel fetch under `LFS_PULL_CONCURRENCY=4`
runs to completion on a 50-path diff without exhausting
GitHub's LFS rate limit.

## Follow-ups landed

- **B-2 fix.** The inner `git lfs pull` inside `pullLfsAll`
  is guarded — when `git lfs` is not installed, the call
  throws inside the fallback, which is the exact input the
  fallback was written to handle. Now the inner call is
  try/caught, the warning is logged, and `cloneRepo`
  returns cleanly. Verified by `lfs.test.ts`:
  `"pullLfsAll swallows git lfs pull failure and logs a
  warning when git-lfs is missing"`.
- **F-1 fix.** `pullLfsPaths` switched from `Promise.all`
  to `Promise.allSettled` so sibling rejections no longer
  leak into `unhandledRejection`. The function surfaces the
  first rejection after every worker settles. Verified by
  `lfs.test.ts`:
  `"pullLfsPaths surfaces the first worker rejection
  after allSettled"`.
- **F-2 fix.** `lfsPathsFromDiff` accepts `opts.log` and
  logs dropped paths so a flaky LFS endpoint surfaces a
  partial-pull warning in the run log. Verified by
  `lfs.test.ts`:
  `"lfsPathsFromDiff logs when a per-path git lfs ls-files
  lookup fails"`.

## Path-safety note (also from the review)

The LFS path inputs are PR-controlled. `isSafeLfsPath`
blocks the argv-injection class — rejects NUL bytes,
control characters, leading `-`, and the empty string. The
rule set is the minimum required for argv safety: the wider
refname charset (used elsewhere) is intentionally NOT applied
because LFS paths come from real diffs and need spaces,
unicode, and leading dots.

## Depends on

- BOOP-200

## Stack slot

02 (landed).