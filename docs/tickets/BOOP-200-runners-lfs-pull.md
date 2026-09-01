# BOOP-200: runners — LFS pull after checkout ✓ landed

## Status

Landed as `4e6e2dd` (squashed into `d3afd81`). Review fix-ups
landed as `325a309` (B-1) and the BOOP-201 path fix as
`4445586`. See `docs/retros/2026-08-31-pr221-7031b93.md` for the
review that drove the B-1 guard.

## Goal

The runner pulls LFS objects for paths the diff touches. Without
this, every review on an LFS repo produces nonsense — the runner
checks out pointer text instead of real bytes, and the LLM
reviews the wrong thing.

## Sub-tickets

- 200a: add `git lfs install --local` in
  `apps/runner/src/lib/git.ts` immediately after the credential
  files are written. `--local` keeps the smudge/clean filters
  scoped to this working tree only — they do not leak into the
  next Job's clone.
- 200b: `git lfs pull` after `git checkout`. Originally the
  ticket scoped this as "unconditional first; BOOP-201 will
  scope it." The shipped implementation skips this step at
  the git.ts level — the scoped pull lives in BOOP-201's
  `lfsPathsFromDiff` + `pullLfsPaths` path. The two tickets
  merged cleanly at the call site.

## Files

- `apps/runner/src/lib/git.ts` (LFS install + checkout
  sequencing)
- `apps/runner/src/lib/lfs.ts` (new, lands as part of
  BOOP-201)
- `apps/runner/src/lib/lfs.test.ts` (new)
- `apps/runner/src/lib/git.test.ts` (add coverage for LFS repo)
- `apps/runner/src/lib/security.ts` (no changes; existing
  refname and SHA guards cover the new LFS invocations)

## Exit criterion

A smoke test against a public LFS repo (a fork of
huggingface/transformers or any repo with `.gitattributes`
declaring LFS) checks out a working tree where every file in
the diff is real bytes. `head -c 200 <file>` returns JSON or
model weights, not the LFS pointer text
`version https://git-lfs.github.com/...`. ✓ verified by the
PR-221 review on the homelab tenant's smoke run.

## Follow-ups landed

- **B-1 fix.** `git lfs install --local` is now wrapped in a
  `try/catch` that logs a warning and continues. The runtime
  image does not ship `git-lfs` (the Dockerfile's apt-get
  list installs `ca-certificates git libffi8 libssl3 zlib1g`
  but not `git-lfs`), so the unguarded install call throws
  before the BOOP-201 fallback path can run. With the guard,
  the BOOP-201 fallback sees a clean repo and runs the full
  pull or the scoped pull per its rules. Verified by
  `git.test.ts`:
  `"cloneRepo continues when git lfs install --local fails"`
  and `"cloneRepo skips LFS pull cleanly when install fails
  and diff has no LFS paths"`.

## Depends on

Nothing. Bottom of the stack.

## Stack slot

01 (landed).