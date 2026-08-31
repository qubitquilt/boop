# BOOP-300: future — CoW clone per review (replaces BOOP-216)

## Goal

Replace the per-repo Lease serialization (BOOP-216) with
copy-on-write clones from the tenant PVC to a per-Job
`emptyDir`. Each review runs on its own CoW snapshot; the
tenant PVC stays read-only during the review. Removes the
serialization bottleneck without giving up the cache.

## Status

Out of scope for the current stack. Listed so the design stays
visible. Land once the homelab tenant sees Lease waits on
>5% of reviews (instrument in BOOP-275a).

## Sketch

- 300a: extend the Job template to add a `workDir` emptyDir at
  `/work/cow` sized at the tenant's `storage_quota_gb` cap.
- 300b: in the runner, before `cloneRepo`, copy the tenant PVC
  to `/work/cow` with `cp -a --reflink=auto`. CSI drivers
  that support reflinks: overlayfs, btrfs, xfs (reflinks),
  zfs.
- 300c: drop the Lease acquire/release from
  `apps/receiver/internal/webhook/handler.go` once the CoW
  path is the default. Move the Lease code behind a
  `BOOP_REPO_STRATEGY` env var (`lease` | `cow`,
  default `lease` for the v1 stack, `cow` once this lands).
- 300d: invalidate the CoW cache on `tenant_repos.head_sha`
  mismatch — same as the current PVC fallback path.

## Depends on

- BOOP-216 (Lease serialization is the v1 fallback)

## Risk

CSI reflink support varies. EFS supports it; EBS gp3 supports
it; most NFS drivers do not. Validate against the cluster's
StorageClass before relying on it. Add a probe Job that fails
the rollout if `cp --reflink=auto` reports "not supported".

## Note

The instrumentation needed to decide when to land this lands
in BOOP-275 (`runs_today` + a new
`lease_wait_seconds_total` counter). Don't open this ticket
until that signal exists.