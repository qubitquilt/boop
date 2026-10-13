# BOOP-214: k8s — per-tenant repo Lease + PVC onboarding controller

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

The receiver learns to create a PVC and a Lease per tenant-repo
at onboarding time. The PVC carries the working tree + LFS
cache; the Lease serializes concurrent reviews of the same
repo (the v1 strategy; BOOP-300 supersedes it with CoW clones
once the bottleneck appears).

## Sub-tickets

- 214a: extend the receiver's `Role` in
  `apps/k8s/base/role.yaml`. Add `coordination.k8s.io` verbs
  `create, delete, get, list, watch, update, patch` on
  `leases`. The PVC permissions already exist for the Job
  volume mounts.
- 214b: add `OnboardTenantRepo(ctx, tenantID, owner, name)` in
  `apps/receiver/internal/webhook/onboarding.go`. Reads the
  tenant's `storage_quota_gb`, creates the PVC
  (`boop-<tenant>-<owner>-<name>`, RWX so multiple runner
  pods can attach — required even with Lease serialization
  because the runner cache is shared across the v1 strategy
  also), creates the Lease object
  (`boop-<tenant>-<owner>-<name>-lock`), creates an init Job
  (`boop-init-<tenant>-<owner>-<name>`) that runs the heavy
  clone, and writes the `tenant_repos` row with
  `pvc_name`, `lease_name`, and `onboarding_state =
  'provisioning'`.
- 214c: the init Job template uses the same `boop-job`
  ServiceAccount and runs the runner image with
  `BOOP_INIT_MODE=1`. The init path skips the LLM and runs
  only:
  1. `git clone --no-checkout <repo>`,
  2. `git lfs install --local`,
  3. `git checkout <default_branch>`,
  4. `git lfs pull` (full pull here — the LFS cache lives
     here, so first review pays it),
  5. POST `/api/internal/onboarding/<tenant>/<owner>/<name>/complete`
     so the receiver flips `onboarding_state` to `ready`.
  Add the `BOOP_INIT_MODE` early exit at the top of
  `apps/runner/src/index.ts`.
- 214d: store the per-tenant setup manifest in the PVC root at
  `.boop/setup.yaml` if the tenant has one
  (BOOP-270's `setup_manifest` JSONB column backs this).
  Pre-populating saves the runner from a checkout dance.
- 214e: registration path. For this ticket, expose
  `OnboardTenantRepo` as an admin API call
  (`POST /api/admin/tenants/<id>/repos`) gated on
  `platform_admin`. The path-based install webhook lands in
  BOOP-241; until then, admins onboard repos by hand.
  As landed, the route is gated in-handler by the per-Job HMAC
  token (BOOP-213) instead of `platform_admin`; unification is
  tracked in BOOP-325.

## Files

- `apps/k8s/base/role.yaml`
- `apps/receiver/internal/webhook/onboarding.go` (new)
- `apps/receiver/internal/webhook/handler.go` (admin route)
- `apps/runner/src/index.ts` (add `BOOP_INIT_MODE` early exit)

## Exit criterion

A test tenant with one repo onboards via the admin API. The
init Job runs to completion; the PVC binds; the Lease object
exists. `kubectl get lease
boop-testco-product-main-lock -n dev-tools` returns the empty
Lease. `kubectl get pvc boop-testco-product-main -n dev-tools`
shows `Bound`. `kubectl get job -l boop.qubit/init=true` shows
the init Job succeeded.

## Depends on

- BOOP-213

## Stack slot

09.