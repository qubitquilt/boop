# BOOP-215: runner — tenant PVC checkout path

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

The runner mounts the tenant PVC at `/work/<tenant>/<repo>` and
checks out from there instead of doing a fresh `git clone` per
Job. The first review of the day pays the LFS pull cost
(BOOP-201); every review after that pays only
`git fetch + checkout + scoped lfs pull`.

## Sub-tickets

- 215a: in `apps/receiver/internal/webhook/jobbuilder.go`, add
  a `Volume` and `VolumeMount` for the tenant PVC. Read the
  PVC name from the `tenant_repos` row. Use
  `subPath: <tenant>/<owner>-<name>` so one shared RWX PVC
  per tenant can hold multiple repos. The sub-path must be
  created by the onboarding controller (BOOP-214d).
- 215b: in `apps/runner/src/lib/git.ts`, branch on
  `ctx.tenantRepo` presence. If present:
  1. skip the `git clone`,
  2. run `git remote set-url origin <tokenized-url>` to
     refresh the auth header (the token in the URL expires
     before the Job does),
  3. run `git fetch --prune --no-tags origin
     +refs/heads/<base>:refs/remotes/origin/<base>`,
  4. run `git checkout -B boop-review <headSha>` (detached-
     branch dance so the cached working tree does not drift),
  5. run the scoped LFS pull from BOOP-201.

  Add the `tenantRepo` and `repoMountPath` fields to the
  runner `Ctx` type in `apps/runner/src/lib/config.ts`.
- 215c: handle the empty-PVC case. If `BOOP_INIT_MODE=1` did
  not run (PVC was just provisioned), fall back to the legacy
  clone path with a single retry. Log a warning so the
  operator knows the cache will be cold.
- 215d: ensure the runner does not write into the PVC outside
  `.boop-cache/` and `.git/`. The setup manifest output
  already lives under `.boop-cache/` per BOOP-202.

## Files

- `apps/receiver/internal/webhook/jobbuilder.go`
- `apps/runner/src/lib/git.ts`
- `apps/runner/src/lib/git.test.ts` (add coverage for the
  cached-path branch + the empty-PVC fallback)
- `apps/runner/src/lib/config.ts`

## Exit criterion

Two consecutive reviews of the same repo: the first review
hits the empty-PVC fallback (PVC just provisioned), then takes
the cached path on retry. The second review runs only the
cached path; its `git fetch` transfers under 1 MB. Both reviews
produce identical findings. The PVC path is read-write but
only `.boop-cache/` and `.git/` see writes; verify with
`diff -r /work/<tenant>/<repo> /tmp/expected`.

## Depends on

- BOOP-214

## Stack slot

10.