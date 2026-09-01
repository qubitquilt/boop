# Operations

Day-2 reference for operators running BoopPr in production.
This file is the runbook section that BOOP-216's
ticket first asked for; future tickets add their own
sections under "Runbooks" (BOOP-289 will add the
`offline-vs-online-reviews` reference).

See also: [deployment.md](./deployment.md),
[architecture.md](./architecture.md),
[runner.md](./runner.md),
[receiver.md](./receiver.md).

## Runbooks

### Tenant-repo Lease stuck after receiver crash (BOOP-216)

**Background.** BOOP-216 serialises per-repo reviews via a
K8s `coordination.k8s.io/v1` Lease. The receiver acquires
the Lease (`boop-<tenant>-<owner>-<name>-lock`) at submitJob
time and releases it from `k8s_reconcile.go`'s
terminal-Job handler. The holder identity is the Job name;
the release uses a compare-and-set on `holderIdentity` so a
stale release cannot drop the lock out from under a live
runner pod.

**Symptoms.**

- The status comment on a stuck review reads `waiting on
  lease boop-<tenant>-<owner>-<name>-lock` for > 30 min.
- `kubectl get lease boop-<tenant>-<owner>-<name>-lock -n
  dev-tools -o yaml` shows a non-empty `holderIdentity`
  pointing at a Job whose K8s pod no longer exists.
- A new review submitted against the same repo blocks at
  the receiver instead of scheduling.

**Why it happens.** The receiver crashed between
`UpsertRun` (which establishes the parent row) and the
reconciler's terminal-Job release pass. The Lease is still
held by the (now-gone) holder's Job name; the K8s API
server has not aged it because the Lease spec does not
set `leaseDurationSeconds`.

**Recovery.** Two paths; pick by whether the runner pod is
still alive.

1. **Runner pod is gone** (the canonical case): the Lease
   will not be released automatically. The K8s API
   server's lease-duration expiry is the safety net — the
   default lease duration is 15 s after the last
   `renewTime`. The receiver's `AcquireLease` does not
   refresh `renewTime` (the runner does not touch the
   Lease), so within ~15 s of the crash the Lease falls
   into "expired" state. A follow-up acquire succeeds and
   the new review runs.
   - Verify: `kubectl get lease boop-<tenant>-<owner>-<name>-lock
     -n dev-tools -o jsonpath='{.spec.renewTime}'`. If the
     timestamp is older than 30 s, the API server has
     already expired the Lease; an immediate resubmit
     succeeds.
   - To unblock faster, force-release the Lease:
     ```
     kubectl patch lease boop-<tenant>-<owner>-<name>-lock -n dev-tools --type=merge \
       -p '{"spec":{"holderIdentity":null,"acquireTime":null,"renewTime":null}}'
     ```
     Then resubmit the review. The compare-and-set on
     `holderIdentity` in `ReleaseLease` means a manual
     patch cannot collide with a healthy release from a
     live runner pod (the live runner's release will see
     `holderIdentity == nil` and silently no-op).

2. **Runner pod is alive** (rare; usually a stuck OOMKilled
   loop or an ArgoCD rollout that left the old pod behind):
   a manual patch from this runbook could clobber the
   live runner's Lease. Check the pod first:
   ```
   kubectl get pod -l job-name=boop-<owner>-<repo>-<pr>-<sha> -n dev-tools
   ```
   If the pod is `Running`, do NOT force-release the
   Lease; the runner will release it on its own terminal
   post. If the pod is in a stuck state (`CrashLoopBackOff`,
   `ImagePullBackOff`), delete the pod so the Job TTL
   kicks in and the reconciler releases the Lease on the
   next pass.

**Prevention.** None — a process crash between the receiver
acquiring and the reconciler releasing is an inherent
window. The receiver's own recovery path is the
`MarkOrphanedRuns` reconciler pass (QUB-135): once the Job
TTL kicks in (1h after completion), the row is marked
orphaned and surfaced on the dashboard. The Lease expiry
is the actual unblock; the orphan-mark is the operator
breadcrumb.

**Related tickets.** BOOP-214 (Lease + PVC provisioning),
BOOP-215 (cached-path checkout), BOOP-216 (this runbook
section), BOOP-300 (CoW-clone strategy that supersedes
Lease serialization once it becomes the throughput
bottleneck).

### SubmitJob waits on Lease (BOOP-216)

**Background.** A webhook submission against a tenant-repo
whose Lease is held by an in-flight review blocks the
receiver until the holder releases. The submitJob path
emits a structured `waiting on lease` log line so the
dashboard surfaces the queue depth; the wait budget is
30 min (`leaseAcquireTimeout` in `apps/receiver/internal/webhook/lease.go`).

**Symptoms.**

- `kubectl logs -n dev-tools deploy/boop-receiver` shows
  `waiting on lease boop-<tenant>-<owner>-<name>-lock`
  with no follow-up `job created` line within a few
  minutes.
- GitHub's webhook delivery retries the call after the
  receiver's 500 response (the receiver writes 500 when
  the Lease acquire times out).

**Why it happens.** Two reviews submitted within ~30 min
on the same repo with no release between them. The second
review's submitJob blocks on the Lease acquire; the
holder's Job is still running (e.g. a 25-min walkthrough
on a slow OpenRouter model).

**Recovery.** No operator action required. The receiver's
acquire will resolve once the in-flight review's
terminal-Job reconciler pass releases the Lease. If the
wait is consistently > 10 min, file a ticket against
BOOP-300 — the Lease becomes the throughput bottleneck
once a single repo needs more than one concurrent
review.

**Diagnosis.**

- `kubectl get lease boop-<tenant>-<owner>-<name>-lock -n
  dev-tools -o jsonpath='{.spec.holderIdentity}'` shows
  the blocking holder.
- `kubectl get job -l app=boop -n dev-tools` shows the
  blocking Job.
- `kubectl logs -n dev-tools job/<blocking-job>` shows
  the runner's current stage.

**Related tickets.** BOOP-216, BOOP-300.

### Receiver cannot find tenant PVC + Lease (BOOP-216)

**Background.** The receiver's `resolveTenantPVCLease`
looks up the tenant + tenant_repo row at submitJob time.
A missing `tenant_repo` row (or a non-ready
`onboarding_state`) returns empty strings for both the
PVC and Lease names, and the Job falls through to the
legacy EmptyDir work-volume path. The Lease acquire is
skipped in this branch.

**Symptoms.**

- `kubectl logs -n dev-tools deploy/boop-receiver` shows
  `tenant_repo onboarding not ready; falling back to
  legacy clone path`.
- The runner Job spec mounts an EmptyDir at `/work`
  rather than the per-tenant PVC.

**Why it happens.** The repo's BOOP-214 onboarding Job
has not finished (or has failed). A common cause is an
init Job that ran out of `ActiveDeadlineSeconds` (30 min)
on a heavy clone.

**Recovery.**

1. Re-check the init Job: `kubectl get job -l
   boop.qubit/init=true -n dev-tools`.
2. If the init Job succeeded but the tenant_repo row
   is still `provisioning`, complete it manually via the
   receiver's admin API:
   ```
   curl -X POST http://boop-receiver.dev-tools.svc.cluster.local:8080/api/internal/onboarding/<tenant>/<owner>/<name>/complete \
     -H "X-BOOP-Runner-Token: <init-job-token>"
   ```
   The init Job token lives in the init Job's env
   (`BOOP_DASHBOARD_TOKEN`); `kubectl get job -o
   jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="BOOP_DASHBOARD_TOKEN")].value}'`.
3. If the init Job failed, delete it + the PVC + Lease
   and re-onboard via `POST
   /api/admin/tenants/<id>/repos`. OnboardTenantRepo is
   idempotent on already-exists.

**Related tickets.** BOOP-214, BOOP-216.