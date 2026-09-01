# BOOP-216: receiver — serialize per repo via Lease

## Status

Landed in this stack. The receiver (not the runner)
acquires and releases the BOOP-214 Lease; the runner is
unaware. Implementation: `lease.go` (helper),
`handler.go:submitJob` (acquire), `k8s_reconcile.go`
(release). Runbook: `docs/operations.md#tenant-repo-lease-stuck-after-receiver-crash`.

## Goal

Two concurrent reviews on the same tenant-repo block on the
Lease object the receiver created at onboarding. The second
review waits until the first completes. Capacity scales by
adding more tenant repos; throughput per repo is bounded by
`Job.activeDeadlineSeconds`.

## Sub-tickets

- 216a: in `apps/receiver/internal/webhook/handler.go`, before
  `submitJob`, acquire the Lease
  (`boop-<tenant>-<owner>-<name>-lock`) with holder identity
  set to `jobName`. Block for up to the Lease TTL (30 min)
  with a 5-min backoff; emit a structured "waiting on lease"
  log line so the dashboard can show the wait.
- 216b: when the Job ends (success or failure), the receiver
  releases the Lease. Add the release as a step in
  `StartJobReconciler`'s terminal-Job handler in
  `apps/receiver/internal/webhook/k8s_reconcile.go`. Use a
  compare-and-set on `holderIdentity` so a stale release from
  a crashed receiver cannot drop the lock out from under a
  live runner.
- 216c: if the receiver crashes mid-review, the Lease expires
  after its TTL and a new review can acquire it. The stale
  Job gets reaped by `ttlSecondsAfterFinished`. Document the
  behavior in the runbook section of `docs/operations.md`.
- 216d: add `apps/receiver/internal/webhook/lease.go` — small
  helper for acquire + release using the
  `coordination.k8s.io/v1` Lease API. Wrap the
  `k8s.io/client-go` calls; unit-test with a fake lease
  client.

## Files

- `apps/receiver/internal/webhook/handler.go`
- `apps/receiver/internal/webhook/k8s_reconcile.go`
- `apps/receiver/internal/webhook/lease.go` (new)
- `apps/receiver/internal/webhook/lease_test.go` (new)

## Exit criterion

Submit three reviews for the same repo in parallel. The first
runs; the second and third block at the receiver (visible in
logs as `waiting on lease boop-acme-product-main-lock`).
When the first completes, the second acquires and runs; the
third follows. Total wall time = sum of Job durations, not
max. A forced crash of the receiver mid-review leaves the
Lease to expire; a follow-up review acquires after the TTL.

## Depends on

- BOOP-215

## Stack slot

11.

## Note

This is the v1 strategy. BOOP-300 supersedes it with CoW
clones once the Lease serialization becomes the throughput
bottleneck on the homelab tenant.