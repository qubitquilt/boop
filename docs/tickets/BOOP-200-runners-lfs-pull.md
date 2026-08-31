# BOOP-200: runners — LFS pull after checkout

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
- 200b: add `git lfs pull` after `git checkout` in the same
  file. Run unconditionally first; BOOP-201 will scope it.

## Files

- `apps/runner/src/lib/git.ts`
- `apps/runner/src/lib/git.test.ts` (add coverage for LFS repo)
- `apps/runner/src/lib/security.ts` (no changes; existing refname
  and SHA guards cover the new LFS invocations)

## Exit criterion

A smoke test against a public LFS repo (a fork of
huggingface/transformers or any repo with `.gitattributes`
declaring LFS) checks out a working tree where every file in the
diff is real bytes. `head -c 200 <file>` returns JSON or model
weights, not the LFS pointer text
`version https://git-lfs.github.com/...`.

## Depends on

Nothing. Bottom of the stack. Land first.

## Stack slot

01.