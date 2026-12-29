# Operations

Day-2 reference for operators running BoopPr in production.
This file is the runbook section that BOOP-16's
ticket first asked for; future tickets add their own
sections under "Runbooks" (BOOP-46 will add the
`offline-vs-online-reviews` reference).

See also: [deployment.md](./deployment.md),
[architecture.md](./architecture.md),
[runner.md](./runner.md),
[receiver.md](./receiver.md).

## Runbooks

### Receiver SLO metrics and alerts (#872)

The receiver exposes `GET /metrics` in Prometheus text format
(`apps/receiver/internal/webhook/metrics.go`, hand-rolled, no external
client library and no DB round-trip on a scrape). HI-3 added cluster
alerting, but nothing watched the product: review success rate,
telemetry ingestion gaps (BOOP-118), Job deadline deaths (BOOP-455)
and reconciler stalls (BOOP-438) were only visible in logs.

**Scope boundary.** The Prometheus scrape config and the
PrometheusRule CRD live in `homelab-infra` and are **not in this PR**.
The alert definitions below are intents for that repository; each one
must carry a `runbook_url` annotation naming the section of this file
listed below. No scrape, alert firing, or live cluster
verification has been performed for these counters.

#### Exposed SLO series

| Metric                               | Type    | Labels                     | Where it is counted                                                                          |
| ------------------------------------ | ------- | -------------------------- | -------------------------------------------------------------------------------------------- |
| `boop_review_total`                  | counter | `tenant`                   | Distinct terminal transitions in `RecordStatus` and the reconciler's `reconcileJobRunStatus` |
| `boop_review_success_total`          | counter | `tenant`                   | Same transitions when the outcome is `succeeded`                                             |
| `boop_job_submission_failures_total` | counter | `failure_class`            | Real error branches of `submitJobCore`, `submitIntent` and `enqueueIntent`                   |
| `boop_telemetry_rejected_total`      | counter | `endpoint`, `status_class` | `telemetryReject`, the single rejection funnel behind #1129's log line                       |
| `boop_run_deadline_exceeded_total`   | counter | none                       | Terminal `DeadlineExceeded` Job conditions and deadline-named runner errors                  |

Two counters (`boop_review_total` and `boop_review_success_total`)
give the success ratio without a division-by-zero or NaN gauge;
labeled series omit empty rows, and the single-series deadline
counter starts at 0. All counters are in-memory and reset on a
receiver restart.

Cardinality and PII bounds:

- `tenant` is the tenant slug/id only, restricted to
  `[a-zA-Z0-9_.-]`, capped at 64 characters, with `(unknown)` for an
  empty value. No emails, PR titles, run ids, tokens or DSNs enter a
  label.
- `failure_class` is closed: `intent`, `build_spec`,
  `empty_skill_set`, `credentials`, `profile`, `store`, `lease`,
  `create_job`, `secret`, `workflow_enqueue`, `other`. Unknown values
  collapse to `other`.
- `endpoint` is closed: `telemetry`, `status`, `stages`, `heartbeat`,
  `lens_telemetry`, `stats`, `other` (the raw request path never
  enters a label). `status_class` is `4xx`, `5xx` or `other`.

#### Four Golden Signals / SLO alert intents

The alert names below are the proposed `PrometheusRule` names for
`homelab-infra`. Thresholds are starting intents for that PR, not
active alerts today.

1. **Review success rate by tenant** (availability) —
   `BoopReviewSuccessRateLow`:

   ```promql
   sum by (tenant) (rate(boop_review_success_total[15m]))
     / sum by (tenant) (rate(boop_review_total[15m]))
   ```

   Page when the ratio stays below 0.95 for 10m with at least five
   terminal reviews in the window. Runbook sections the alert must
   name: **OpenRouter account out of credits (BOOP-387)** for
   model/credit failures, and **SubmitJob contends on Lease
   (BOOP-16)** when reviews are backing up behind a long run.

2. **Job submission failures** (availability) —
   `BoopJobSubmissionFailures`:

   ```promql
   sum by (failure_class) (rate(boop_job_submission_failures_total[5m]))
   ```

   Page on sustained nonzero rate; `failure_class` picks the branch.
   Runbook sections the alert must name: **SubmitJob contends on Lease
   (BOOP-16)**, **Receiver cannot find tenant PVC + Lease (BOOP-16)**,
   and **gVisor node install (BOOP-566)** for `create_job` failures.

3. **Telemetry 4xx rate** (errors / ingestion gap, BOOP-118) —
   `BoopTelemetry4xxHigh`:

   ```promql
   sum by (endpoint) (rate(boop_telemetry_rejected_total{status_class="4xx"}[5m]))
   ```

   Page on sustained rejections (start at > 0.02/s). The receiver's
   `telemetry ingestion rejected` log line (#1129) gives the run,
   endpoint, status, reason and payload shape without leaking payload
   values; a 401 points at a token mismatch. Runbook sections the
   alert must name: **Per-Job token rotation** and **Receiver SLO
   metrics and alerts (#872)**.

4. **30-minute deadline rate** (latency / saturation, BOOP-455) —
   `BoopRunDeadlineExceeded`:

   ```promql
   rate(boop_run_deadline_exceeded_total[15m])
   ```

   Page on sustained nonzero rate. This counts runs killed at the
   K8s Job's `activeDeadlineSeconds` (30 min default; tenant
   overrides can raise it, e.g. re-reviews), which often leave no
   terminal runner status POST — the reconciler's terminal-Job pass
   is the fallback counter (BOOP-438). Runbook sections the alert
   must name: **OpenRouter account out of credits (BOOP-387)**,
   **Auto-fix lease queueing (BOOP-157/BOOP-162)**, and **SubmitJob
   contends on Lease (BOOP-16)**.

### gVisor node install (BOOP-566)

**Background.** Runner Jobs can run under gVisor, a userspace kernel:
the container's system calls are served by `runsc` instead of the
host's. The RuntimeClass is in the repository
(`apps/k8s/base/runtimeclass-gvisor.yaml`, handler `runsc`), but the
class is only a name. A node has to accept the shim before a pod can
run under it, and that install is an operator step on the node, not a
manifest.

**What a node needs.**

1. The `runsc` binary and containerd's shim beside it
   (`containerd-shim-runsc-v1`), installed into the containerd
   runtime's search path. On k3s the binaries live under
   `/var/lib/rancher/k3s/data/<hash>/bin/`, and k3s picks up a
   `runsc` there on its own.
2. The label `boop.qubitquilt.dev/gvisor=true`. The RuntimeClass
   schedules on that label, and the receiver stamps the same label as
   the runner Job's node selection, so a node without the shim is
   excluded rather than tried.
3. The `gvisor` RuntimeClass to exist. k3s registers it itself when
   it finds `runsc` on a node. When it does not, the repository's
   manifest declares it, and ArgoCD applies it with the rest of the
   base.

**How it is verified.** Read-only, from outside the node:

```sh
# the class is registered
kubectl get runtimeclass gvisor

# the node carries the label
kubectl get nodes -l boop.qubitquilt.dev/gvisor=true

# the shim is on the node (needs shell access to it)
sudo -u root ls -l /var/lib/rancher/k3s/data/*/bin/runsc
```

The third check is the one that matters: the class and the label can
both be present while the node has no shim, and the pod then stays
`Pending` with `ContainerCreating` and a `FailedCreate` event that
says the runtime is unknown.

**The page size decides whether the shim works at all.** On arm64,
gVisor supports 4K and 64K page granules. A node whose kernel uses
16K pages makes the shim abort at startup, and the pod stays
`Pending` with the sandbox gone. The shim, the label and the
RuntimeClass can all be correct and the pod still fails, so check the
page size before installing:

```sh
# the kernel's page size, on the node
getconf PAGE_SIZE
```

`4096` or `65536` is a candidate. `16384` is not: this cluster's
arm64 nodes run the Asahi `+16k` kernel, and gVisor's arm64 build
cannot run on it. The 2026-11-19 install on `qubit-quilt-node-4`
proved it the hard way and was rolled back. A node that reports
`16384` needs a different kernel image with 4K pages, or the sandbox
has to move to its own node pool. The x86-64 nodes report `4096`.

**What happens when a node is replaced.** The label and the shim are
per-node, and neither comes from the repository. A new node has to
get both, or the scheduler will not offer it to a runner pod. Until
it does, the runner pods land on the remaining labelled nodes, and
the review queue absorbs the difference.

**Turning the flag on.** `BOOP_RUNNER_ISOLATION=1` in the
`boop-config` ConfigMap. Before it is turned on, the measured
overhead has to be under the ceiling in
[infrastructure.md](./infrastructure.md#runner-isolation-gvisor) and
the compatibility script (`apps/runner/scripts/gvisor-compat.ts`, BOOP-568) has to
have run on the node. The flag ships off.

**The node selection the flag needs.** `BOOP_RUNNER_NODE_SELECTOR` in
the same ConfigMap, as comma-separated `key=value` labels. It is
required whenever `BOOP_RUNNER_ISOLATION=1`: with the flag on and no
selector, the receiver refuses to start with `isolation is on but no
node selection was given: set BOOP_RUNNER_NODE_SELECTOR to the label of
a node that accepts the runsc shim`. Set it to the label the node
carries, `boop.qubitquilt.dev/gvisor=true` (see "What a node needs"
above). With the flag off the value is ignored, so a manifest can carry
it before the cluster has a node that accepts the shim.

**Turning the flag off, and its retirement criterion.** The flag is a
switch, not a promise: the credential boundary is the enforcement
point and the kernel is defence in depth. So the flag goes away when
the isolation layer stops being part of the product's answer, and the
criterion is written before it does:

- **What has to be true for the flag to go:** the compatibility
  script's last measurement is recorded in
  [infrastructure.md](./infrastructure.md#runner-isolation-gvisor) and
  the overhead stayed under the ceiling for a full release cycle
  **or** the tenant-facing promise never depended on the sandbox
  (the token boundary carried it alone). Either is enough; neither
  needs to wait for the other.
- **Who may remove it:** the maintainer, in one PR that deletes the
  env var, the `RuntimeClass` manifest, and the node label. The
  `BOOP_RUNNER_ISOLATION` flag is never left set to `0` in a
  manifest: a flag that reads "off" is a flag nobody reads.
- **What must not happen:** the flag is not removed while a review
  runs under the sandbox, and the removal PR records the last
  measurement it relied on.

### Tenant-repo Lease stuck after receiver crash (BOOP-16)

**Background.** BOOP-16 serialises per-repo reviews via a
K8s `coordination.k8s.io/v1` Lease. The receiver acquires
the Lease (`boop-<tenant>-<owner>-<name>-lock`) at submitJob
time and releases it from `k8s_reconcile.go`'s
terminal-Job handler, from `AdminCancelRun` when a running
review is cancelled (#1447), and from `k8s_reconcile.go`'s
orphaned-Lease sweep when a holder Job is absent past the
startup grace window (#1447). The holder identity is the Job
name; every release uses a compare-and-set on
`holderIdentity` so a stale release cannot drop the lock out
from under a live runner pod.

**Symptoms.**

- The status comment on a stuck review reads `waiting on
lease boop-<tenant>-<owner>-<name>-lock` for > 30 min.
- `kubectl get lease boop-<tenant>-<owner>-<name>-lock -n
dev-tools -o yaml` shows a non-empty `holderIdentity`
  pointing at a Job whose K8s pod no longer exists.
- A new review submitted against the same repo blocks at
  the receiver instead of scheduling.

**Why it happens.** Two paths, and only one of them is a crash.

1. The receiver crashed between `UpsertRun` (which establishes
   the parent row) and the reconciler's terminal-Job release
   pass. The Lease is still held by the (now-gone) holder's Job
   name.
2. A run that held the Lease was **cancelled** (BOOP-143). Before
   #1447, `AdminCancelRun` deleted the K8s Job and recorded the
   cancel on the run row without releasing the Lease, and the
   deleted Job was never listed again so the reconciler's
   terminal-Job release pass never saw it. This is what happened
   on 2026-12-16, when a review of `qubitquilt/boop#1445` was
   cancelled with "Not needed" and the repository stopped taking
   reviews for 22 hours. Since #1447, `AdminCancelRun` releases
   the Lease with CAS on `holderIdentity` and drains queued work,
   and `reconcileJobsOnce` sweeps orphaned Boop Leases whose
   holder Job is gone past the 1-minute startup grace window —
   so a stuck Lease now only persists if the receiver itself is
   down or cannot reach the Lease API.

K8s never expires Lease objects server-side — `leaseDurationSeconds`
is a contract between clients, not an API-server GC — and
`AcquireLease` has no staleness check for a foreign holder
(it polls until the deadline, then errors).

**Recovery.** A stale held Lease blocks resubmits until
something releases it. Two paths; pick by whether the
runner pod is still alive.

1. **Runner pod is gone** (the canonical case): the Lease
   will not be released automatically. Either wait for the
   receiver's reconciler to observe a terminal state for a
   Job (it cannot here — the Job is gone, so this branch
   never fires) or force-release the Lease by hand:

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

**Prevention.** Both windows are now covered by the receiver (#1447).

- A cancelled run that held the Lease releases it immediately in
  `AdminCancelRun` (CAS on `holderIdentity`) and drains any queued
  review for that repository.
- A process crash between acquiring and releasing — or a transient
  K8s error during cancel release — is reaped by the reconciler's
  orphaned-Lease sweep once the holder Job is absent from the
  namespace past the 1-minute startup grace window, draining queued
  reviews for that repository. Manual `kubectl patch lease` is only
  needed when the receiver itself is unavailable.

The receiver's `MarkOrphanedRuns` reconciler pass (QUB-135) marks the
run row orphaned once the Job TTL (1h after completion) has passed and
the Job is gone — that is the operator breadcrumb, not the unblock.

**The isolated mode has no Lease to get stuck.** With
`BOOP_REPO_MODE=isolated` the review path takes no Lease at all: each
review has its own working tree and the tenant PVC holds a git cache
the review borrows objects from. A repository stuck behind a stale
Lease in that mode is a different fault, and the recovery above does
not apply to it.

**Related tickets.** BOOP-14 (Lease + PVC provisioning),
BOOP-15 (cached-path checkout), BOOP-16 (this runbook
section), BOOP-50 (the CoW-clone strategy, superseded by the
isolated mode in #1451), #1447 (a cancelled run orphans the
Lease), #1451 (the isolated mode).

### SubmitJob contends on Lease (BOOP-16)

**Background.** A webhook submission against a tenant-repo
whose Lease is held by an in-flight review does not create a
Job. `leaseAcquireMaxWait` is 5 min (lease.go:70), but every
caller passes the webhook's 8-second context
(`webhookTimeout`, handler.go:492), so the effective wait is
8s. On contention the receiver now parks the submission as
one row in `pr_pending_reviews` (keyed on owner/repo/PR
number, newest head wins), writes the `runs` row as
`pending`, and acks HTTP 202 with `status: "queued"`. GitHub
stops redelivering. The reconciler's terminal-Job pass
starts exactly one queued PR when the Lease frees, resolving
that PR's current head from GitHub first so a superseded SHA
is never reviewed. It does NOT block the receiver for 30
min. The submitJob path emits a structured `queued review` log
line — with `waiting_on` naming the admission control in words
(`lease` or `budget`) and the Lease's own name beside it when there
is one — so the queue is visible in logs.

**Symptoms.**

- `kubectl logs -n dev-tools deploy/boop-receiver` shows
  `queued review` with the PR, the head SHA and the
  `waiting_on` reason — `lease` or `budget` — in place of the old
  `waiting on lease failed` + 500.
- The webhook delivery shows 202 (`queued`), not 500; GitHub
  does not retry it.
- The queued run appears as `pending` in `boop runs list`,
  not as a phantom `running` row.

**Why it happens.** Two reviews submitted while an earlier
one on the same repo is still in flight. The second
review's submitJob polls the Lease acquire (5s cadence)
until the webhook context expires; the holder's Job is
still running (e.g. a 25-min walkthrough on a slow
OpenRouter model). The Lease stays held for the whole Job:
force-releasing it while the runner is live would clobber
the shared checkout.

**Recovery.** No operator action required. When the holder's
Job reaches a terminal state, the reconciler releases the
Lease and dispatches one queued PR on the same tick. A burst
drains one PR per release, so a long queue clears over
several reviews rather than at once. Explicit re-reviews and
dashboard retries still take the old 500 + GitHub-redelivery
path: their `-r{N}` name and parent-run identity cannot
survive the PR-keyed queue. If the wait is consistently >
10 min, file a ticket against BOOP-50 — the Lease becomes
the throughput bottleneck once a single repo needs more than
one concurrent review.

**Diagnosis.**

- `kubectl get lease boop-<tenant>-<owner>-<name>-lock -n
dev-tools -o jsonpath='{.spec.holderIdentity}'` shows
  the blocking holder.
- `kubectl get job -l app=boop -n dev-tools` shows the
  blocking Job.
- `kubectl logs -n dev-tools job/<blocking-job>` shows
  the runner's current stage.
- `pr_pending_reviews` rows for the repo show what is
  waiting and `requested_at` shows how long each has waited.

**Related tickets.** BOOP-16, BOOP-50.

### Auto-fix lease queueing (BOOP-157/BOOP-162)

The `auto_fix` stage is the Job's tail: after the fixer pushes, the
Job still owes the fix-summary comment, cleanup and `done`, so the
repo Lease is **held for the Job's entire duration** — the
`leaseDurationSeconds` TTL does not clear it; the terminal-Job
reconciler pass does. A fix Job plus its automatic re-review
therefore serializes every other PR in that repo behind it, and a
concurrent PR's webhook takes the standard ~8s → 202 `queued`
path above and waits for a release.

The fixer slice is tenant-tunable (`BOOP_AUTOFIX_DEADLINE_MS`,
default 20 min; `BOOP_AUTOFIX_MAX_ITERATIONS`, default 4). Raising
it lengthens the queue, not just the Job: the runner logs the
worst-case arithmetic (review ceiling + fixer slice + ~5 min of
posting headroom) at boot on the `runner-budget` line — check that
sum against the tenant's `runner_resources.active_deadline_seconds`
before raising either knob.

**Related tickets.** BOOP-157, BOOP-162, BOOP-16.

### Auto-fix rollout (BOOP-163)

**Permission prerequisite.** The tenant App must carry `Contents:
read & write` ([deployment.md](./deployment.md) — console:
Permissions → Contents). Until a tenant's App flips, the fix push
403s and the runner posts the permission skip comment — the review
never fails, so the permission change is not a deploy dependency.
Write expands what a prompt injection can do from read-the-repo to
push-to-the-branch; the mitigations are structural (BOOP-158's
bounds, one commit, BOOP-159's read-only git for the fixer, no
force-push) and the commit itself is the audit record.

**Rollout dial.** One flag row per tenant:
`PUT /api/admin/settings/flags/<tenant>/auto_fix` with
`{enabled: true, rollout_pct: 10}` — the upsert creates the row
(BOOP-44's page then toggles it; it has no create form). Start at
10%, watch the numbers, widen deliberately. No tenant-wide
default-on.

**Prerequisite:** BOOP-67 (fix-credit) lands before the dogfood —
without it the re-review's prior-findings classification over-reports
"still open" for exactly the findings Boop itself just fixed, and
the numbers mislead.

**Dogfood numbers to record** (one real PR, end to end): duration,
LLM cost (the `autofix` lens row), skip-path hits (race / bounds /
permission), and the lease-queueing effect on a second PR in the
same repo. Fill in here as measured; the table starts empty on
purpose.

| Date | PR  | Duration | Cost | Skip paths | Notes             |
| ---- | --- | -------- | ---- | ---------- | ----------------- |
| —    | —   | —        | —    | —          | not yet dogfooded |

**Rejected alternatives** (recorded so the next revisit starts from
evidence; full rationale in the ticket): a dedicated sandbox pod +
tainted node pool; per-repo image builds; an off-cluster devpod;
and a tenant-declared verification command. The declared command is
the natural fallback if the denylist posture proves insufficient.

**Related tickets.** BOOP-163, BOOP-158, BOOP-159, BOOP-67.

### Comment-trigger ack reaction (BOOP-170)

**Permission prerequisite.** The platform App must carry `Reactions:
read & write` ([deployment.md](./deployment.md#github-app-setup) —
console: Permissions → Reactions). One App serves every tenant, so
granting it means editing the one platform App, and every
installation re-accepts the new permission before tokens minted
afterwards can use it — the same fleet-wide cost as any ceiling
change in
[secrets.md](./secrets.md#the-platform-apps-permission-ceiling-boop-564).
The repository holds no App manifest: the permission set is
console-only, and these docs are its record.

**Ack behavior.** After a comment-triggered review's Job is created,
the receiver posts a 👀 reaction on the trigger comment
(`AddCommentReaction`, handler.go:1862) and logs `add reaction` at
WARN if the call fails. The attempt is best-effort by design: no
retry, and a failed ack never blocks or fails the review — the
runner is already in flight. The reaction is posted only after Job
creation succeeds, so it never acks a review that did not start. The
👀 is the trigger author's immediate confirmation that the request
landed; the review summary follows when the runner finishes.

**BOOP-564 interaction.** Enabling the permission widens the
installation permission ceiling — the receiver's full-scope
installation token, which is what `AddCommentReaction` rides. It
does not widen runner Jobs: per-Job tokens are minted narrowed to
the profile's `token_permissions` (`review` / `review-autofix`),
neither profile carries a reactions grant, and the runner never
posts reactions. The widening is receiver-only.

**Symptoms when withheld.** Every comment-triggered run logs
`WARN add reaction ... 403 Resource not accessible by integration`,
and the trigger author sees no 👀 until the review summary posts.
Grant `Reactions: read & write` on the App, re-open each
installation to accept it, then re-trigger on a scratch PR: the 👀
lands and the WARN stops.

**Related tickets.** #1139 (BOOP-170), BOOP-564 (per-Job narrowing).

### Receiver cannot find tenant PVC + Lease (BOOP-16)

**Background.** The receiver's `resolveTenantPVCLease`
looks up the tenant + tenant_repo row at submitJob time.
A missing `tenant_repo` row (or a non-ready
`onboarding_state`) returns empty strings for both the
PVC and Lease names, and the Job falls through to the
legacy EmptyDir work-volume path. The Lease acquire is
skipped in this branch.

**Symptoms.**

- `kubectl logs -n dev-tools deploy/boop-receiver` shows
  `lease not provisioned; falling back to legacy work volume`
  (handler.go:1684).
- The runner Job spec mounts an EmptyDir at `/work`
  rather than the per-tenant PVC.

**Why it happens.** The repo's BOOP-14 onboarding Job
has not finished (or has failed). Two shapes, and the
row alone cannot tell them apart — it reads `provisioning`
either way:

- the init Job is still running (a heavy clone is fine for
  the full 30-minute `ActiveDeadlineSeconds`);
- the init Job is finished, and its completion callback
  never landed.

The reconciler resolves that within a tick: a failed init
Job, or one that is simply gone once the attempt is older
than ten minutes, marks the row `failed`. A row still
`provisioning` therefore means an attempt is genuinely in
flight, or the receiver is not running.

**Recovery.**

1. Re-check the init Job and the claim:
   ```
   kubectl get job -l boop.qubit/init=true -n dev-tools
   kubectl get pvc -n dev-tools | grep boop-
   ```
2. If the init Job succeeded but the row is still
   `provisioning`, complete it manually via the receiver's
   admin API:
   ```
   curl -X POST http://boop-receiver.dev-tools.svc.cluster.local:8080/api/internal/onboarding/<tenant>/<owner>/<name>/complete \
     -H "X-BOOP-Runner-Token: <init-job-token>"
   ```
   The init Job token lives in the init Job's env
   (`BOOP_DASHBOARD_TOKEN`); `kubectl get job -o
jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="BOOP_DASHBOARD_TOKEN")].value}'`.
3. If the init Job failed, Resync from the repos settings
   screen (`POST /api/tenants/<id>/repos/<owner>/<name>/resync`).
   It replaces the finished init Job, so deleting it by hand
   is not part of the recovery.
4. Never delete a Bound PVC as part of a retry: it holds the
   clone, the LFS cache, and the code graph. A **Pending** PVC
   is the exception, and its cause is usually the storage class
   (see below).

**BOOP-393 deploy-time acceptance (pugquilt).** The unit suites do not
start the assembled init pod. After rollout, the operator must run
onboarding for a tenant repo and verify all three live checks:

1. The init pod starts, clones into the tenant PVC, POSTs the internal
   completion callback, and the Job reaches `Complete`.
2. `tenant_repos.onboarding_state` reaches `ready` and `last_synced_sha`
   is stamped for that repo.
3. The next review Job mounts the tenant PVC at subPath
   `<tenant>/<owner>-<name>` instead of an EmptyDir.

These checks are the ticket's remaining live acceptance gate. BOOP-393
stays in review with its code PR and moves to done only after this
operator run passes.

**Related tickets.** BOOP-14, BOOP-16, BOOP-393.

### Onboarding PVC never binds (wrong StorageClass for the cluster)

**Background.** Every onboarding PVC requests `ReadWriteMany`, because
review pods for one repo may land on different nodes and the LFS cache
sits beside the working tree. A StorageClass that cannot serve RWX
leaves the claim `Pending` forever; one whose volumes cannot be mounted
leaves it `Bound` and the init pod stuck.

**Symptoms.**

- `kubectl get pvc -n dev-tools | grep boop-` shows the tenant-repo claim
  `Pending`.
- `kubectl describe pvc <claim>` carries
  `failed to provision volume with StorageClass "<class>": ... only
supports ReadWriteOnce`.
- `kubectl describe pvc <claim>` carries `ExternalProvisioning`, naming
  a provisioner no Deployment announces (the dead `nfs-client` class
  does this).
- The claim is `Bound` but the init pod never starts:
  `kubectl describe pod` shows `FailedMount` with an NFS timeout,
  because the bound PV points at a backend that no longer answers.
- In the console the repo shows `running`/`provisioning` and "never"
  under Last synced. After the grace it flips to `failed`; the receiver
  log line `reconcile onboarding: marked failed ... init job is gone` is
  the record the Job no longer provides.

**Why it happens.** `TENANT_PVC_STORAGE_CLASS` is empty and the cluster's
default StorageClass is ReadWriteOnce-only — bare-metal `local-path` is
the common case. `local-path` additionally raises the
`NodePath only supports ReadWriteOnce` message even after the scheduler
has picked a node, so the claim looks "in progress" rather than
rejected.

A class that names a provisioner id no Deployment announces never gets a
volume. A class that also carries statically provisioned PVs can bind one
of them before dynamic provisioning runs, so a healthy provisioner is not
enough on its own.

**Recovery.**

1. Confirm the class the cluster actually serves. On pugquilt that is
   `boop-tenant-nfs`
   (`apps/k8s/overlays/pugquilt/tenant-pvc-storageclass.yaml`), served
   by the running `infrastructure/nfs-client-provisioner`, which
   announces `k8s-sigs.io/nfs-subdir-external-provisioner`. Two
   neighbouring classes look right and are not. `nfs-client`
   references provisioner id `nfs-client`, which no deployment
   announces, so claims on it sit in `ExternalProvisioning` forever.
   `nfs-shared` has the right provisioner id but also carries six
   statically provisioned RWX volumes whose NFS backends
   (`192.168.10.7`, `192.168.10.10`) do not answer, so a claim on it
   can bind one of those and hang on mount instead of provisioning.
   ```
   kubectl get storageclass \
     -o custom-columns='NAME:.metadata.name,PROVISIONER:.provisioner'
   kubectl -n infrastructure get deploy nfs-client-provisioner \
     -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}'
   ```
2. Confirm the receiver booted with the new class. It reads
   `TENANT_PVC_STORAGE_CLASS` once, at startup, so a ConfigMap sync
   without a rollout leaves the old value running. The overlay copies
   the value into the pod template, so a sync that carries the change
   also rolls the pod; after a manual ConfigMap edit, roll it yourself.
   ```
   kubectl -n dev-tools get deploy boop-receiver \
     -o jsonpath='{.spec.template.metadata.annotations.boop\.qubit/tenant-pvc-storage-class}{"\n"}'
   kubectl -n dev-tools rollout status deploy/boop-receiver
   ```
3. Replace the claim. `createPVCForTenantRepo` treats an existing claim
   as success, so the class change never rewrites one; the claim has to
   go for the retry to create it against the new class.

   **Pending.** Nothing is mounted, so deleting it loses nothing:

   ```
   kubectl -n dev-tools delete pvc boop-<tenant>-<owner>-<name>
   ```

   **Bound, and its volume does not mount.** This is the one case where
   deleting a Bound PVC is the recovery, and the exception to step 4 of
   _Receiver cannot find tenant PVC + Lease_ above. That rule protects a
   volume holding the clone, the LFS cache and the code graph; this
   volume cannot be mounted, so it holds none of them. Check first:

   ```
   # The claim is Bound, and to which PV
   kubectl -n dev-tools get pvc boop-<tenant>-<owner>-<name> \
     -o jsonpath='{.status.phase} {.spec.volumeName}{"\n"}'
   # The PV's backend, and whether it answers on 2049 from a pod
   kubectl get pv <pv> -o jsonpath='{.spec.nfs.server}:{.spec.nfs.path}{"\n"}'
   kubectl -n dev-tools run probe-nfs --rm -i --restart=Never \
     --image=python:3.12-alpine -- \
     python3 -c "import socket; socket.create_connection(('<server>', 2049), 3).close()"
   # Nothing still mounts the claim; its finalizer holds a delete in
   # Terminating while a pod references it
   kubectl -n dev-tools get pods -o json | jq -r \
     '.items[] | select(.spec.volumes[]?.persistentVolumeClaim.claimName=="boop-<tenant>-<owner>-<name>") | .metadata.name'
   ```

   `probe-nfs` exits 0 when the server accepts the connection and deletes
   itself on exit. A traceback is the negative answer, and its type
   (`ConnectionRefusedError`, `TimeoutError`, `OSError` for no route)
   names why.

   A stuck init pod counts as a mount. Let its Job reach the 30-minute
   `ActiveDeadlineSeconds`, or delete the Job, before deleting the
   claim, or `kubectl delete pvc` sits in `Terminating`.

   What is lost is the clone, the LFS cache and the code graph, all
   rebuilt by the init Job from the tenant's GitHub App on the next
   resync. A PV whose `persistentVolumeReclaimPolicy` is `Retain`
   (every statically provisioned one) keeps its directory and moves to
   `Released`. Do not delete a PV you do not own; for one of the
   `nfs-shared` static volumes that is `homelab-infra`'s call.

4. Resync from the repos settings screen.

**Related tickets.** BOOP-392; this was found while diagnosing a tenant
whose `qubitquilt/boop` onboarding sat `provisioning` for 19 days.

### OpenRouter account out of credits (BOOP-387)

**Background.** OpenRouter bills in arrears and can reach a zero or
near-zero balance between billing cycles. The runner hits the 402
first. Since BOOP-386 the two 402 shapes behave differently:

- **Permanent 402** (`limit_source: openrouter_credits` in the body —
  the account itself is out of credits) fails on the first attempt.
  No SDK retries, no stage retries: the walkthrough guard re-detects
  the wrapped error and fails the run, and the stage retry helper
  skips the remaining attempts. The one exception is the narrator:
  credits can run out after the experts already produced findings,
  and there the narrate stage synthesizes the partial-failure review
  from those findings (not-an-approval, confidence `low`) instead of
  discarding them — the synthesis is local and makes no further
  model call. The status comment carries the credit-naming message
  within minutes — the 30-minute `activeDeadlineSeconds` stall is
  gone.
- **Transient 402** (`in_flight_budget_exhausted` — the in-flight
  budget resets as parallel experts drain) retries in the runner's
  SDK wrapper: Retry-After honoured when the SDK attaches headers,
  otherwise the same backoff curve, bounded by the
  `BOOP_OPENROUTER_RETRY_WINDOW_MS` window.

**Symptoms.**

- For a permanent 402: the status comment flips to `failed` within
  minutes with a message naming the 402 and the response body
  (`OpenRouter completion failed (402): <body>`) — unless the 402 hit
  only the narrator call, in which case the experts' findings post as
  a partial review naming the credit exhaustion. A stuck
  `Reviewing <sha>` comment plus a `DeadlineExceeded` Job now
  indicates something else (a hang or a retry storm), not a dead
  account.
- The runner log contains the wrapped OpenRouter error:
  `OpenRouter completion failed (402): <body>`. The body
  fields (`limit_source: openrouter_credits`, the model, and
  the full upstream response) are preserved in the
  `boop-expert-failure` artifact — `error.body` is capped at 2,000
  chars and `error.raw` at 4,000 chars.

**How to read the balance.** The `OPENROUTER_API_KEY` lives in
`boop-secrets`. Two reads:

```
# account-level balance
GET https://openrouter.ai/api/v1/credits
Authorization: Bearer <OPENROUTER_API_KEY>

# the key's own usage breakdown
GET https://openrouter.ai/api/v1/auth/key
Authorization: Bearer <OPENROUTER_API_KEY>
```

**How to read the diagnostic.** The runner log carries the
wrapped 402 at the `openrouter` lens line:
`OpenRouter completion failed (402): <body>`. The body fields
(`limit_source: openrouter_credits`, the model, and the full
upstream response) are serialized into the run's dispatch
snapshot (`serializeExpertFailure` in `sdk.ts:816`). A Job
killed by `activeDeadlineSeconds` may never flush its artifacts
to storage; the dispatch snapshot is written to the Job's work
volume and is not available via the artifact API.

**Recovery.** Recharge the account at openrouter.ai. A permanent-402
run has already reached `failed` by the time you read the comment —
no stuck Jobs to clear. Cancelling a still-running Job is only
relevant for the transient shape when its retry window is unusually
long.

**Where the bundle lives.** The runner uploads the bundle as an
`expert_failure` artifact at failure time — from the run's failure
paths and from its SIGTERM handler, so a deadline-killed Job publishes
it during the pod's grace window rather than losing it to the
end-of-run flush that never runs. A SIGKILL that arrives before the
SIGTERM window (grace already exhausted) still loses the bundle; the
diagnostic then survives only in the runner log line below.

**What to do with runs that died.** The receiver deduplicates by SHA
— a re-push of the same commit does **not** re-trigger a review.
A deliberate re-review of an already-reviewed SHA takes its own
`-r{N}` run id (dashboard re-run, on-demand Review now, `@BoopPr
review`), so it never inherits the prior run's stage state nor
overwrites its row (BOOP-510). A pull-request webhook delivery is not
a re-review and keeps the canonical name. Within the prior Job's
first hour the comment path still acks duplicate; delete the Job to
force the re-review. To re-trigger a specific run, first confirm the prior run reached
`failed` (check `GET /api/admin/runs/{id}`), then POST to the admin
API with a body that includes `confirm: true` and a `reason` for the
audit trail:

```
POST /api/admin/runs/{id}/rerun
Content-Type: application/json

{
  "confirm": true,
  "reason": "OpenRouter credits exhausted, retry after recharge"
}
```

The full rerun contract — `{confirm, reason}` body, 400 when
`confirm` is false or `reason` is empty, 409 on a non-terminal prior
run, and the optional `stage`/`scope` retrigger fields — is
documented in [receiver.md](./receiver.md). A `failed` row is
guaranteed within ~30 s of the Job's `activeDeadlineSeconds` firing:
the reconciler syncs every 30 s and flips deadline-killed rows to
`failed` on the tick after the Job exits.

**Read path.** To read the bundle for a deadline-killed Job, fetch the
run's diagnostics as a platform admin — the detail response carries the
run's artifact rows:

```
GET /api/admin/runs/{runId}
```

Filter the `artifacts` array for `kind === "expert_failure"` — the
bundle is the `expert-failures-detail.json` bytes (an array of
`SerializedExpertFailure` objects: `name`, `error.message`,
`error.statusCode`, `error.body` ≤ 2 KB, `error.raw` ≤ 4 KB,
`error.retryAfterMs`, `error.durationMs`). To download the raw bytes:

```
GET /api/admin/runs/{runId}/artifacts/{artifactId}/raw
```

Auth: both routes are platform-admin gated (`RequireSession` +
`RequirePlatformAdmin` — GitHub org ownership, same as admin sign-in).
The `{artifactId}` is the integer `id` field from the artifact row in
the diagnostics response.

**Related tickets.** BOOP-387, BOOP-386 (faster 402 failure, separate
decision-gated change).

> **Note.** The 400/409/202 wire shape is pinned at handler level in
> `rerun_test.go`; the empty-reason 400 branch is accurate but unpinned
> by tests. Doc claims are based on code inspection; a follow-up should
> add integration coverage (BOOP-609).

### IngressRoute CR drift (BOOP-22)

The receiver's router controller reconciles one
`boop-webhook-<slug>` IngressRoute per tenant every 30s.
It treats already-exists as success and corrects drift by
delete + recreate (update/patch are not granted). If a
tenant's webhook 404s, check
`kubectl get ingressroute -n dev-tools | grep boop-webhook-`:
a missing CR means the tenants row is missing or the
controller cannot list CRs (RBAC drift); a stale host
matcher fixes itself on the next tick.

### RustFS artifact presign 503s (BOOP-17/BOOP-18)

The presign trio (`/api/runs/{id}/artifacts/presign`,
`/index`, `/presign-get`) returns 503 while
`RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` are unset — the
preset shape of a fresh deployment before the
`rustfs-admin` Secret has been populated. The startup log
line (`rustfs` with `credentials_set=false`,
main.go:323-331) shows the state without firing a webhook.
Populate the Secret and restart; the endpoints recover
without any other action.

### RustFS bucket bootstrap (BOOP-399)

The `bootstrap-bucket` Job uses the AWS CLI with the `rustfs-admin`
credentials. It creates the configured bucket with Object Lock only
when `HeadBucket` returns 404 and the admin's bucket list omits it.
Other lookup failures stop the Job.
It sets Compliance retention for a new bucket, then reads the policy
back. An existing bucket is read-only: the Job fails if Object Lock,
Compliance mode, or the configured number of days does not match.
The configured default is 90 days. A retention change requires a
maintainer-approved maintenance window. Stop admitting new reviews and
let all active review Jobs finish, including their final artifact uploads,
before blocking uploads. Artifact uploads are best-effort; three
consecutive failures open a per-run circuit breaker. Blocking uploads
while reviews continue can lose artifacts, not defer them. Confirm
RustFS is healthy and that the drained runs' final artifact indexes were
recorded and their expected objects are readable before blocking uploads.
Job completion alone does not prove upload success. If RustFS failed or
a circuit breaker opened during the drain, preserve the logs and stop
the change for maintainer review: draining cannot recover lost artifacts.

Plan the drain from each active Job's actual `status.startTime` and
`spec.activeDeadlineSeconds`, allowing for pod termination grace. Defaults
are 30 minutes for first reviews and 45 minutes for re-reviews, but tenant
overrides can change them. Use the latest remaining deadline as the
planning bound, not a guarantee of successful uploads. If Jobs remain
active beyond that bound and termination grace, stop and investigate;
do not force-delete them to satisfy the maintenance window.

After draining reviews, stop issuing presigned PUT URLs to every client.
Wait for all previously issued URLs to expire before changing retention.
The receiver currently gives PUT URLs a 15-minute lifetime; measure the
wait from the last URL issued and account for clock skew. Verify the
effective lifetime if that setting changes. New URLs do not invalidate
old URLs, which retain their original explicit retain-until date.
Keep review admission and presign issuance paused during the change.
Update the existing bucket policy separately and verify it. Set
`BOOP_RUSTFS_BUCKET_RETENTION_DAYS` in both the `rustfs` namespace's
`rustfs-config` and the receiver namespace's separate `rustfs-config`
(`dev-tools` in pugquilt). The receiver maps the latter to
`RUSTFS_BUCKET_RETENTION_DAYS` and reads it at startup. The receiver does
not enforce the bootstrap Job's 1..3650 range. Before restarting it,
validate both namespace values as integers within that range and confirm
they match the verified bucket default. An operator must restart the
receiver through the approved deployment process. Empty or unparseable
receiver values use 90 days at startup (parse errors log a warning).
Nonpositive configured values fall back to 90 when presigning; positive
values have no upper bound. After restart, check the new receiver's
`rustfs` startup log: its `retention_days` must be positive, within the
approved range, and equal to the verified bucket policy. Do not resume
on a fallback or mismatched value.
Issue a controlled test presign and verify that its upload carries the
intended retain-until date before resuming presigns and review admission.
Before resuming, require evidence that callers supplying per-artifact
`retention_days` overrides enforce the approved retention range and
minimum. Since #1007 the receiver treats the bucket default (and the
tenant's `retention.artifact_days`) as a floor: a smaller override is
raised to the floor and logged, and every value is capped at 3650
days. A value of 1 can no longer shorten a new version to one day of
Compliance retention, and an excessive value cannot exceed the
bootstrap Job's range. Updating the bucket default does not override
explicit upload retention or extend already-written versions.
The Job does not update existing policies or existing object versions.

The Job pod template is immutable, and its TTL can retain a completed
Job for 24 hours. For this rollout, a maintainer should pause the sync,
inspect the old Job and save its logs. Confirm no bootstrap Job is
running, then approve removal of `job/bootstrap-bucket` in the `rustfs`
namespace. After removal, sync the ArgoCD application to recreate the
Job from the new manifest. Check the new Job result and lock policy.
Do not delete the bucket or run concurrent creators.

A failed policy write after bucket creation leaves a bucket without
verified default retention. A retry will not change that bucket. Check
Job logs and the existing lock configuration, then have an operator
resolve the policy before retrying. Do not delete or recreate the bucket
to clear the error. A longer existing retention also fails verification;
the Job never shortens it automatically. `HeadBucket` can return 404
when a caller lacks access. If the bucket list contains the name or a
create fails, inspect permissions and bucket ownership. The absence
check and create are not atomic; do not run concurrent bucket creators.

Run the offline contract tests with
`python3 -m unittest discover -s apps/k8s/base/rustfs/tests -v`.
The AWS CLI is required for the wire tests. The `script-check` workflow
runs the suite on the existing remote BuildKit builder using
`tests/Dockerfile` and the same pinned AWS CLI image as the Job. It uses
`--no-cache-filter test` so every gate executes the tests, with no network
access beyond loopback in the test step. Fork PRs do not access the
remote builder; their wire coverage requires a maintainer-controlled
trusted-branch run. Locally, with a Buildx builder available, run:

```sh
docker buildx build --platform linux/arm64 --progress plain \
  --no-cache-filter test --target test --output type=cacheonly \
  --file apps/k8s/base/rustfs/tests/Dockerfile apps/k8s/base/rustfs
```

This non-root build stage does not reproduce `docker run --read-only`.
It proves CLI behavior against stubs, not production security parity.
The production Job still uses `readOnlyRootFilesystem: true` and writable
scratch space at `/tmp`. When changing the pinned CLI
image, run those tests with the new image: the create test checks that
its HeadBucket 404 wording reaches the creation branch.
After an approved deployment, check the Job result and use
`aws s3api get-object-lock-configuration` against RustFS to verify the
live policy. These local tests do not prove live storage health.

### RustFS erasure-pool verification (BOOP-397)

**Maintainer-only, after approved ArgoCD deployment.** These live checks
were not executed by the implementation agent. A manifest render does not
prove pool layout, readability, bootstrap success, or bucket retention.
BOOP-397 stays open until the maintainer records this evidence.
Do not migrate objects or switch the live `rustfs` Service here: BOOP-398
owns cutover.

1. Deploy through `pugquilt-dev-tools-boop-rustfs`, which owns
   `apps/k8s/base/rustfs` directly. The bootstrap Job now targets
   `http://rustfs-ec.rustfs.svc.cluster.local:9000`, not the legacy endpoint.
   If the old Job still exists, follow the immutable-Job replacement
   procedure above: save its logs, confirm no creator is running, and
   approve removal before ArgoCD recreates it. Never run concurrent bucket
   creators: the absence check and creation are not atomic.
2. Confirm four ready pool pods, four fresh claims, and unchanged legacy
   Service selection:

   ```sh
   kubectl -n rustfs get pods -l app=rustfs-ec -o wide
   kubectl -n rustfs get pvc data-rustfs-ec-0 data-rustfs-ec-1 data-rustfs-ec-2 data-rustfs-ec-3
   kubectl -n rustfs get svc rustfs -o jsonpath='{.spec.selector}'
   kubectl -n rustfs get endpointslice -l kubernetes.io/service-name=rustfs -o wide
   kubectl -n rustfs exec rustfs-ec-0 -- rustfs info build
   kubectl -n rustfs logs -l app=rustfs-ec --all-containers=true --prefix --tail=-1
   ```

   The legacy selector must remain `app=rustfs`, with no new pool pod IPs
   in its endpoints. Confirm the expected `1.0.0` build. Require no
   `storage_class_zero_redundancy` warning on any new pod. Do not confuse
   legacy single-drive warnings with the new pool's logs.
   `rustfs info` reports local build/configuration information, not the
   live erasure layout. Use the official RustFS client with an already
   configured, privately stored alias `boop-ec` for the new ClusterIP:

   ```sh
   rc admin info cluster boop-ec --json
   ```

   Require one pool, one erasure set, four online drives (one per new
   pod), and STANDARD parity 2. The admin response, not pod count or
   `rustfs info` alone, is the live layout evidence. See the
   [official status reference](https://docs.rustfs.com/en/operations/status-check).

3. Confirm bootstrap completion and save the logs:

   ```sh
   kubectl -n rustfs wait --for=condition=complete job/bootstrap-bucket --timeout=300s
   kubectl -n rustfs logs job/bootstrap-bucket
   ```

   Require the final required-object-lock-configuration success message.
   A failure leaves the live legacy path unchanged. Inspect the new pool
   and policy rather than deleting a bucket, claims, or `format.json`.

4. From an approved client inside `rustfs`, with AWS CLI and private admin
   credentials already available in its environment, verify the policy.
   Do not print credentials or put them in command arguments. Set
   `AWS_DEFAULT_REGION=us-east-1` and disable shell tracing.

   ```sh
   endpoint=http://rustfs-ec.rustfs.svc.cluster.local:9000
   aws --no-cli-pager --endpoint-url "$endpoint" s3api get-object-lock-configuration --bucket boop-artifacts
   ```

   Require Object Lock `Enabled`, default mode `COMPLIANCE`, `Days: 90`,
   and no `Years` field. Do not accept Job completion as a substitute for
   reading the live policy. An unexpected policy requires maintainer
   review, not an automatic overwrite.

5. Record each new pod's IP from step 2. On the same in-namespace client,
   write one unique test object through the new ClusterIP, then read the
   exact returned version through each pod IP. Replace the four positional
   values below with those recorded IPs before running:

   ```sh
   set -eu
   key="boop-397-verification/$(date -u +%Y%m%dT%H%M%SZ)-$$"
   printf 'BOOP-397 pool readability\n' > /tmp/boop-397-source
   version=$(aws --no-cli-pager --endpoint-url "$endpoint" s3api put-object \
     --bucket boop-artifacts --key "$key" --body /tmp/boop-397-source \
     --query VersionId --output text)
   test -n "$version" && test "$version" != None
   set -- POD_IP_0 POD_IP_1 POD_IP_2 POD_IP_3
   for ip in "$@"; do
     aws --no-cli-pager --endpoint-url "http://$ip:9000" s3api get-object \
       --bucket boop-artifacts --key "$key" --version-id "$version" /tmp/boop-397-read
     cmp /tmp/boop-397-source /tmp/boop-397-read
   done
   ```

   Require every GET and byte comparison to succeed. Save the object key,
   version, four IPs, and results without credentials. The test version has
   90-day Compliance retention: leave it to expire, do not try to bypass
   its lock. This controlled write tests the new pool only.

If any gate fails, stop before BOOP-398. Preserve both sets of claims and
legacy routing. Reverting these manifests does not authorize deleting the
new pool's PVCs or locked objects. Restore only the reviewed configuration
through ArgoCD; investigate partial bootstrap using the preceding runbook.

### RustFS legacy-to-EC migration (BOOP-398)

**Maintainer-only. This PR (tooling only) changes no live routing.** It adds
a manual copy Job at
`apps/k8s/base/rustfs/migration/copy-legacy-to-ec-job.yaml` mounting the
sibling `copy-legacy-to-ec.sh` from a ConfigMap the operator creates by hand
(step 2), deliberately absent from the sibling `kustomization.yaml` so
ArgoCD never creates or retries it. The legacy Service selector and the
live endpoint
(`RUSTFS_ENDPOINT=http://rustfs.rustfs.svc.cluster.local:9000`) are
unchanged. Cutover is a later, separate PR (step 6). Do not run any step
here from a developer workstation against the live cluster without an
approved freeze window.

**Scratch space and maximum object size.** The Job's `scratch` emptyDir
(`/tmp`) carries a `sizeLimit: 2Gi` and the container has an
`ephemeral-storage` limit of `2Gi`; the two are matched so a single
oversized object cannot fill the volume and trigger eviction without
the script recording a `FAIL key=` line first. The per-object size gate
in `copy-legacy-to-ec.sh` defaults to `MAX_OBJECT_SIZE=2080374784`
(2 GiB minus 64 MiB of headroom for the listing page and entries file
sharing `/tmp`) and rejects an object at or above that byte limit before
downloading it. `MAX_OBJECT_SIZE` must be a positive integer number of
bytes; a malformed value fails preflight with exit 2. An object above
the limit must be handled separately (e.g. by splitting it or copying
it through an alternative path); it will appear in the `FAIL key=`
rerun work list and does not block the rest of the migration.

The Job lists each legacy pod by its pod IP (the legacy `rustfs` Service
load-balances across three single-drive pods, so listing the Service would
show only one pod's objects), paginates `list-objects-v2`, skips a key
whose EC head size already matches, and otherwise downloads, hashes
(`sha256sum`), uploads, and head-verifies. Stdout carries only
`key|sha256|size` lines for objects it copied — the artifacts dump's field
order and delimiter (step 4), so the two are directly diffable;
`SKIP`/`FAIL` diagnostics go to stderr, and any per-object failure makes
the Job exit nonzero with the failures listed. The exit contract is:
`0` complete, `1` per-object or per-source failures (the `FAIL` lines are
the rerun work list), and `2` preflight configuration error (unset or
placeholder endpoint, a `DEST_ENDPOINT` equal to a source endpoint, unset
bucket or credentials, missing `jq`/`sha256sum`) — exit 2 happens before
any S3 call and copies nothing, so fix the manifest and rerun. A rerun is
a delta copy. The copy log alone is not the
gate: a size-matching skip cannot tell two same-size objects apart, so the
sha256 sweep in step 5 must pass before any flip.

#### 1. Prerequisite gate: BOOP-397 closed on evidence

Run the [BOOP-397 verification](#rustfs-erasure-pool-verification-boop-397)
above and record its evidence first. Migration does not start until the
EC pool is proven: four ready pods, one pool / one erasure set / four
online drives at STANDARD parity 2 from `rc admin info cluster boop-ec`,
the bootstrap Job complete against the EC endpoint, and the live object
lock policy read back (`Enabled` / `COMPLIANCE` / `Days: 90`, no `Years`).
The copy Job assumes the `boop-artifacts` bucket already exists on EC; if
it does not, every upload fails and the Job exits nonzero.

#### 2. Pre-freeze full copy

Create the script ConfigMap, fill the endpoint placeholders in the Job
manifest immediately before applying (pod IPs change on restart, so never
commit filled values), then apply. The create is a dry-run apply so a
rerun refreshes the same ConfigMap instead of failing on it:

- `DEST_ENDPOINT`: `http://rustfs-ec.rustfs.svc.cluster.local:9000`
- `SOURCE_ENDPOINTS`: one `http://<legacy pod IP>:9000` per legacy pod,
  space-separated (currently three), from
  `kubectl -n rustfs get pods -l 'app=rustfs,!app.kubernetes.io/component' -o wide`
  (the `POD-IP` column). The `app=rustfs` selector excludes the
  `app=rustfs-ec` pods; the `!app.kubernetes.io/component` exclusion
  drops the migration Job's own pod, which borrows `app=rustfs` for the
  NetworkPolicy but carries that component label.

```sh
kubectl -n rustfs create configmap rustfs-migration-copy-script \
  --from-file=copy-legacy-to-ec.sh=apps/k8s/base/rustfs/migration/copy-legacy-to-ec.sh \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n rustfs apply -f apps/k8s/base/rustfs/migration/copy-legacy-to-ec-job.yaml
kubectl -n rustfs wait --for=condition=complete job/rustfs-migration-copy --timeout=12h
for pod in $(kubectl -n rustfs get pods -l 'job-name=rustfs-migration-copy' -o name); do
  kubectl -n rustfs logs "$pod"
done > copy-full-1.log
```

The Job deadline is 12 h and `ttlSecondsAfterFinished` keeps the finished
Job for 7 days; export the logs before deleting anything. The Job's
`restartPolicy` is `Never`, so each attempt is its own pod: export every
attempt pod's log (the loop above), because the first attempt's copied
lines are part of the record step 5 cross-checks. Requiring exit 0 still
applies — exit 2 means the placeholders or endpoints never got filled in
and nothing was copied. A failed attempt or operator rerun re-executes
the listing and skips what is already copied at matching size, so it is
safe to rerun (delete the finished Job first — the pod template is
immutable). Writes still land on
legacy during this phase, so this run is a bulk head start, not the final
state. Objects copied now take the EC bucket's default 90-day Compliance
retention from the copy date.

#### 3. Freeze writes

Open the flip PR now (step 7) and get it reviewed; merging happens inside
the freeze window, only after step 5 passes. Then freeze:

1. Wait for in-flight review pods to drain:
   `kubectl -n dev-tools get pods -l app=boop --field-selector=status.phase=Running`
   must be empty. A runner holding a minted presigned URL can still PUT
   directly to legacy, so a scaled-down receiver alone is not a freeze.
2. Scale the receiver to 0 (`kubectl -n dev-tools scale deploy/boop-receiver --replicas=0`).
   This stops new presigned URLs, new artifact rows, and the retention
   sweep's deletes on legacy for the duration of the window. Existing
   webhooks queue/retried by GitHub redelivery; note the window length for
   the tenant-facing message.

#### 4. Final delta copy and database dump

Refill the pod-IP placeholders from a fresh
`kubectl -n rustfs get pods -l 'app=rustfs,!app.kubernetes.io/component' -o wide`
(legacy pods may have restarted; the exclusion keeps the step-2 migration
pod out of the source list), delete the step-2 Job, re-apply the script
ConfigMap (step 2's dry-run apply) and the Job, wait, and export every
attempt pod's log to `copy-delta.log` (step 2's per-pod loop). Require
exit 0: exit 1 means the failure list in the log is the work list — fix
the cause and rerun the delta rather than proceeding — and exit 2 means
the endpoints were never filled in, so nothing was copied at all.

Under the freeze, dump the artifact inventory the gate checks. One row
per `s3_key` is required; the `HAVING` query must return nothing. Rows
whose `blob_retention` state is `tombstoned` are excluded (deleted
objects are legitimately absent from both pools):

```sh
kubectl -n dev-tools exec -i boop-db-0 -- psql -U boop -d boop -t -A -F '|' \
  > artifacts-dump.txt <<'SQL'
SELECT DISTINCT a.s3_key, a.sha256, a.size_bytes
FROM artifacts a
LEFT JOIN blob_retention b ON b.s3_key = a.s3_key
WHERE COALESCE(b.state, 'live') = 'live'
ORDER BY a.s3_key;
SQL
kubectl -n dev-tools exec -i boop-db-0 -- psql -U boop -d boop -t -A -F '|' <<'SQL'
SELECT s3_key, COUNT(*) FROM (
  SELECT DISTINCT s3_key, sha256, size_bytes FROM artifacts
) d GROUP BY s3_key HAVING COUNT(*) > 1;
SQL
```

Artifact keys contain no `|` or space (the copy Job and this sweep are
both field-delimited); if the dump ever shows a key with either, stop and
rework the delimiters before trusting the compare. Rows with an empty
`sha256` or `size_bytes = 0` are recorded as unverifiable by hash — the
sweep still size-checks them (`size_bytes = 0` passes only when HEAD
reports `ContentLength` 0), and they need a manual GET spot-check.

#### 5. Verification sweep (the gate)

From an approved client inside `rustfs` with private admin credentials
already in its environment (the BOOP-397 step-4 pattern; never print
credentials), check every dump row against the EC endpoint: HEAD for
size, GET + `sha256sum` for hash. Also compare copied lines from both Job
logs against the dump as a cross-check — copied lines are
`key|sha256|size` (three `|` fields, the second a 64-hex sha256), the
same shape as the dump, so they must be a subset of it line-for-line;
anything in the dump that was neither copied nor `SKIP`-clean in a log
must be explained by the sweep.

```sh
endpoint=http://rustfs-ec.rustfs.svc.cluster.local:9000
fail=0; checked=0; unverifiable=0
while IFS='|' read -r key sha size; do
  head_size=$(aws --no-cli-pager --endpoint-url "$endpoint" s3api head-object \
    --bucket boop-artifacts --key "$key" --query ContentLength --output text 2>/dev/null) || {
      echo "MISSING $key"; fail=$((fail+1)); continue; }
  if [ "$head_size" != "$size" ]; then
    echo "SIZE $key head=$head_size dump=$size"; fail=$((fail+1)); continue
  fi
  checked=$((checked+1))
  if [ -z "$sha" ]; then unverifiable=$((unverifiable+1)); continue; fi
  aws --no-cli-pager --endpoint-url "$endpoint" s3api get-object \
    --bucket boop-artifacts --key "$key" /tmp/boop-398-check >/dev/null 2>/dev/null || {
      echo "GETFAIL $key"; fail=$((fail+1)); continue; }
  got=$(sha256sum /tmp/boop-398-check | awk '{print $1}')
  [ "$got" = "$sha" ] || { echo "SHA $key got=$got dump=$sha"; fail=$((fail+1)); }
done < artifacts-dump.txt
echo "checked=$checked unverifiable=$unverifiable failures=$fail"
```

Require `failures=0`. Also diff the key sets: list EC and each legacy pod
(`aws s3api list-objects-v2` per endpoint, `--no-paginate` off) and
require every legacy key present on EC. That catches objects with no
artifact row. Any failure keeps the receiver frozen on legacy and the
flip PR unmerged; rerun the delta copy (step 4) after fixing the cause.

#### 6. What the flip PR changes (later, separate PR)

Exactly one manifest fact: the legacy `rustfs` Service selector in
`apps/k8s/base/rustfs/statefulset.yaml` changes from `app: rustfs` to
`app: rustfs-ec`. `RUSTFS_ENDPOINT` and every receiver env value stay
as they are — the Service name now fronting the EC pods is the only
change. That PR must also deliberately update the pins in
`tests/test_erasure_pool.py` (the byte-identical legacy hash and selector
assertions) rather than letting them fail unexplained. The
`pugquilt-dev-tools-boop-rustfs` ArgoCD Application syncs the change; the
legacy pods keep running, unselected.

#### 7. Flip, receiver roll, and smoke checks

Inside the same freeze window, after step 5 passes: merge the flip PR and
sync ArgoCD. While the receiver is still frozen, verify the data path:

1. `kubectl -n rustfs get endpointslice -l kubernetes.io/service-name=rustfs -o wide`
   lists only EC pod IPs (`app=rustfs-ec` pods), none of the legacy IPs.
2. Through the unchanged Service endpoint
   `http://rustfs.rustfs.svc.cluster.local:9000`, GET three sampled
   migrated keys (one per legacy source pod) and compare `sha256sum`
   against the dump.
3. Write one unique smoke object through the same Service endpoint and
   read it back through each EC pod IP (the BOOP-397 step-5 pattern with
   three positional IPs). The smoke object takes 90-day Compliance
   retention; leave it to expire.

Then unfreeze: scale the receiver back to its normal replica count and
roll it (`kubectl -n dev-tools rollout restart deploy/boop-receiver`,
wait for the rollout) so any pooled connection a surviving pod holds to a
legacy pod IP is dropped. Confirm the receiver responds and booted on the
new pod (`curl -fsS http://boop-receiver:8080/api/version` from a
`dev-tools` pod; boot log `receiver_version` postdates the restart), run
one real review, and confirm its artifacts land on EC (dump row exists;
GET through the Service returns the bytes the runner PUT) with no presign
503s in the receiver log.

#### 8. Legacy retirement timing

Do not scale down or delete the legacy StatefulSet, pods, or
`data-rustfs-{0,1,2}` claims in the flip PR. Keep them intact through the
rollback window (step 9) and at least 7 days of clean post-flip smoke,
then scale the legacy StatefulSet to 0 in a separate operator action and
keep its PVCs another 30 days as the last-resort copy source (starting a
legacy pod again makes its objects readable by pod IP). Delete claims
only after that window and a final dump-vs-EC sweep.

#### 9. Rollback

**Before unfreezing (step 7 incomplete or smoke failed while frozen):**
revert the flip PR (selector back to `app: rustfs`), sync ArgoCD, roll
the receiver, re-run smoke checks 1–3 against legacy, and unfreeze.
Nothing was written to EC except the step-7 smoke object, which stays
locked on EC and expires on its own clock; legacy remains the complete
copy. If the failure is pre-flip (step 5), there is nothing to roll back:
unfreeze on legacy and investigate.

**After unfreezing:** selector revert alone is not a rollback — new
writes since the flip exist only on EC. Fix forward where possible. A
true rollback then needs those EC-only objects copied back to legacy
pods first (a reverse copy with the same Job shape, endpoints swapped),
then the selector revert, then a repeat of step 5 against legacy. Treat
any post-unfreeze rollback as a new migration, not a revert.

### Release rollback verification

After a rollback (a `sync-image-digests` dispatch per
[deployment.md](./deployment.md#rollback), merged and synced by
ArgoCD), verify the running receiver is the version you pinned. The
manifest alone does not prove it: the receiver reads its env once at
boot, so a sync that did not roll the pod leaves the old bytes
running.

1. `GET /api/version` on the receiver returns the stamped `version`
   and `commit`. It must name the rollback target, not the release
   being rolled back from:

```sh
kubectl -n dev-tools run --rm --restart=Never --image=curlimages/curl -- \
  curl -fsS http://boop-receiver:8080/api/version
```

2. The boot log agrees: the `receiver_version` / `receiver_commit`
   fields on the receiver's boot line name the same version and
   commit, on a pod created after the sync. A boot line from before
   the sync means the Deployment never rolled — check the ArgoCD sync
   and the digest pin before assuming the rollback landed.

```sh
kubectl -n dev-tools logs deploy/boop-receiver --tail=200 \
  | grep receiver_version
```

The runner has no endpoint to ask: it is consumed on the next Job
submit, whose log opens with the runner's `version` / `commit` stamp.
Check that line on the first review Job after a runner rollback.

### Per-Job token rotation

Runner POSTs authenticate with a per-Job HMAC token minted
from `BOOP_JOB_TOKEN_SECRET` (in `boop-secrets`), scoped to
the Job name and expiring at the Job's
`activeDeadlineSeconds` + grace (5 min). Verification is
stateless against the receiver's current secret, so
rotating the secret requires a receiver restart, and the
restart invalidates tokens held by in-flight runners —
their final telemetry/status POSTs will 412 until a
re-delivery or rerun. Rotate only when a token leak is
suspected, and expect to requeue in-flight reviews.

### Granting platform admin (BOOP-87)

Nothing to seed. Admin admission is GitHub **org ownership**:
the callback calls `GET /orgs/qubitquilt/memberships/{user}` with
the signer's own access token and admits only `role == "admin"`. To
grant someone admin, make them an owner of the `qubitquilt` org on
GitHub. To revoke, demote them there. There is no `platform_admins`
row to insert and no IdP client to configure.

That call is bounded by the App's installation permissions. The
BoopPr App must carry the organization `Members: read` permission,
and its installation on `qubitquilt` must grant it — see
[secrets.md](./secrets.md#github-app-setup-walkthrough). A GitHub
App's user-to-server token inherits the App's granted permissions,
so "the user's own token answers it" is not sufficient on its own.

#### Both console sign-ins return 502: GitHub egress ranges

If tenant and admin callbacks log `exchange code` with
`connect: connection refused` to `github.com:443`, check the receiver's
`allow-receiver` NetworkPolicy before changing OAuth credentials.
On 2026-11-11, both sign-ins failed because GitHub resolved to
`4.236.95.112` or `20.172.24.160`, outside the policy's stale allowlist.
The receiver returned 502 before it could exchange the OAuth code.

Compare the destination IP with the live policy and GitHub's published
IPv4 ranges:

```sh
kubectl -n dev-tools get networkpolicy allow-receiver -o yaml
curl -fsS https://api.github.com/meta \
  | jq -r '[.api[], .web[]] | unique[]' | grep -v ':'
```

Refresh the GitHub rule in `apps/k8s/base/network-policy.yaml` from both
`.api` and `.web`. Keep TCP/443 only; do not replace the allowlist with
unrestricted internet egress. Render the pugquilt overlay and deploy
through a PR and ArgoCD. NetworkPolicy changes need no receiver restart.

After sync, verify the live policy contains the published ranges and
check HTTPS connectivity from the receiver pod's network namespace.
Complete a fresh sign-in on each console and check receiver logs for
new exchange failures. A homepage 200 does not prove OAuth works.
Do not reuse an old callback URL or publish OAuth codes in diagnostics.
Rollback is a revert PR restoring the previous policy, which also
restores the login failure if GitHub still uses the new ranges.

#### Admin sign-in returns 502

The log line to grep:

```
kubectl logs deploy/boop-receiver -n dev-tools | grep "admin callback: org membership"
```

`status 414` with `Resource not accessible by integration` means
GitHub refused the membership read, not that the user is not an
owner. The App is missing the organization `Members` permission, or
the installation has not accepted it since the App changed. Grant it
and re-open the installation on `qubitquilt` to accept. The 502 is
correct behavior — the receiver cannot admit or deny from an unknown
answer, so it fails closed.

`status 404` is different: that is a real answer meaning the user is
not a member of `qubitquilt`. Check their role on GitHub.

The receiver 503s `/auth/admin/login` until the admin session
secret and the platform GitHub OAuth credentials are present — see
[secrets.md](./secrets.md#admin-sso-surface-boop-279-boop-337). An
authenticated non-owner gets a receiver-rendered 414 page and never
reaches the admin console.

`platform_admins` still exists and is still worth knowing about,
but it is **no longer the admission source**:

- It backs the settings UI at
  `GET/POST/DELETE /api/admin/settings/admins` (BOOP-44, audited
  `admin.grant` / `admin.revoke`), so its rows are a managed list.
- Those rows grant nothing at login. An owner with no row signs in;
  a non-owner with a row still gets the 414.
- Whether the table is deleted or repurposed as an explicit
  deny-list is a separate decision.

Revoking an admin's access therefore means changing their GitHub org
role. Their existing `boop_admin_session` cookie keeps verifying
until it expires (24h), because the claim is mint-time state. For an
immediate cutoff, rotate `BOOP_ADMIN_SESSION_JWT_SECRET` — that
invalidates every admin cookie at once (and only admin cookies;
`BOOP_SESSION_JWT_SECRET` is a separate key and tenant sessions are
untouched).

### Offboarding a tenant (BOOP-43)

The tenant-detail page's danger zone (or `DELETE
/api/admin/tenants/<id>` directly) offboards a tenant: the
receiver pauses the tenant, deletes the `boop-webhook-<slug>`
IngressRoute CR and the tenant's repo PVCs + Leases (the
RBAC role has carried the delete verbs since BOOP-14/BOOP-22
for exactly this), stamps `tenants.offboarded_at/offboarded_by`,
and audits `tenant.offboard`. The tenant row is NOT deleted —
run + audit history survives; a webhook from an offboarded
tenant acks 202 `ignored / tenant offboarded` after HMAC
verify (GitHub stops retrying; the delivery is dropped).

Since #1007 offboarding also deletes the tenant's blob content as far
as Object Lock allows. Blobs already past their Compliance
retain-until are deleted now; the rest stay tracked in
`blob_retention` and the retention sweep deletes them at expiry,
leaving a tombstone. The `tenant.offboard` audit details carry
`deleted_blobs` (removed now) and `pending_blob_expiry` (still locked —
an expired row the sweep has not reached is not counted as locked). DB
history is still preserved — offboarding is not a database purge.

Ordering and refusals:

- The endpoint REFUSES (409) while the tenant has
  pending/running reviews — the PVC delete would fail a live
  run mid-flight. Pause the tenant and let the runs drain,
  then retry. (This replaces the plan's "cleanup Job waits
  out the Lease" shape: the drain is the operator's pause +
  wait; the deletes are direct API calls, no intermediary
  Job image or RBAC actor exists.)
- A partially-failed K8s cleanup still offboards the tenant
  logically; the response + audit details name the resources
  that WERE deleted. Orphans are cleaned by hand:

  ```sh
  kubectl -n dev-tools delete ingressroute boop-webhook-<slug>
  kubectl -n dev-tools delete pvc -l boop.qubit/tenant=<slug>
  kubectl -n dev-tools delete lease -l boop.qubit/tenant=<slug>
  ```

- Re-offboarding an offboarded tenant is a 409 (already
  offboarded); there is no un-offboard — re-onboard the
  tenant fresh if it comes back.

### Feature-flag rollout semantics (BOOP-44 / BOOP-354)

The settings page's flags toggle rows in `feature_flags`
(`(tenant_id, flag_key)` PK, `enabled`, `rollout_pct`,
migration v18) and, since BOOP-354, repo-scoped rows in
`feature_flag_repo_overrides` (`(tenant_id, repo_full_name,
flag_key)` PK, migration v36). At submit time — AFTER the cap
gates and BEFORE the Job spec is built — the receiver resolves
the tenant's enabled rows against the run's bucketed user hash
(trigger GitHub user id % 100; 0 when absent, so a 100%
rollout reaches legacy-path runs too), applies any repo
override for the run's `owner/name`, and stamps the resolved
set into the Job's `BOOP_FEATURE_FLAGS_JSON` env var. The
runner's `src/lib/flags.ts` zod-parses the map (absent/malformed
= empty set; a broken stamp must never fail a review).
Semantics:

- `enabled=false` or a deleted row = the flag is invisible
  on the next Job — toggles apply without a receiver
  restart.
- `rollout_pct=N` reaches bucket `< N` only: 100 = everyone,
  0 = nobody (even enabled). The bucket is stable per user,
  so a mid-rollout percentage change moves users between
  cohorts but never flickers within a run.
- A repo override **replaces** the tenant-wide row for that
  repo: a repo row that is disabled, or whose rollout misses
  the bucket, suppresses a tenant-wide on for that repo alone;
  deleting the override falls back to the tenant row. Removing
  a repo (the `installation.repositories` path) leaves its
  override rows dormant — resolution simply never matches the
  repo again.
- Flags affect runner behavior ONLY — never receiver
  routing (the resolution precedes the spec build by
  contract; the receiver's webhook path is flag-blind).

### Offline vs online reviews (BOOP-46)

Two review paths exist; they are metered differently on
purpose.

|               | `boop prs review` (online)                         | `boop review [--offline]` (local)                                   |
| ------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| Where it runs | Through the receiver, as a K8s Job                 | Locally, as a standalone command                                    |
| Auth          | The user's session (loopback OAuth)                | The operator's `gh auth` token (PRs) or local git + OpenRouter key  |
| Metered       | Yes — tenant usage and monthly-budget enforcement  | No — no tenant quota is consumed                                    |
| Config used   | The tenant's runner image, budget, persona, lenses | Remote tenant review context when logged in; local defaults offline |
| Run history   | Stored on the tenant (visible in the UI, billed)   | Nowhere — the output is local only                                  |

Use `boop prs review` (or `boop review --remote`) for anything that should be tracked,
billed, or visible to the tenant. Use `boop review` (or `boop review --offline`) for the
operator's own local reviews. The two
share the runner pipeline (`apps/runner/src/index.ts` +
`scripts/artifact-writer.ts`); `boop review` sets
`BOOP_LOCAL_REVIEW=1` and never posts to GitHub or creates a hosted run. The source-mode
equivalent is `bun run review`.

### Backup and retention after BOOP-47

The store is Postgres. The receiver's retention loop prunes
expired runs and runs `ANALYZE runs` on the 5-minute tick;
Postgres' autovacuum reaps the dead tuples on its own schedule,
so the old WAL-checkpoint / incremental-vacuum knobs are gone.

The in-process backup loop writes `pg_dump --format=custom`
snapshots (`boop-YYYY-MM-DD.dump`) to the /backups PVC daily and
prunes past the `BACKUP_KEEP` window. `pg_dump` runs without schema
filters (`-n`/`--schema`) or exclusions (`-N`/`--exclude-schema`), so
each snapshot covers every schema in the database, including the DBOS
`dbos` schema when durable orchestration is enabled (BOOP-530).
Restore:

```sh
gunzip -c boop-YYYY-MM-DD.dump  # not needed for custom format
kubectl -n dev-tools exec -i boop-db-0 -- \
  pg_restore --dbname=$POSTGRES_DB --clean --if-exists \
  < boop-YYYY-MM-DD.dump
```

`DB_VACUUM_INTERVAL` is accepted but ignored (kept so old
deployment manifests boot); the value does nothing since BOOP-47.

Frozen review blobs follow the bucket's Compliance window (#1007). The
receiver's retention tick deletes an object once its `retain_until`
has passed and records a `blob_retention` tombstone (tenant, run, kind,
key, size, digest, deleted-at) in the same database. Tombstones are
purged after the 365-day run-retention window. Inspect the ledger with:

```sh
kubectl -n dev-tools exec -i boop-db-0 -- psql "$POSTGRES_DB" -c \
  "select state, count(*) from blob_retention group by state;"
```

A row stuck in `live` past its `retain_until` means the delete is
failing — check the receiver log for `blob retention sweep: delete`,
then confirm the object's lock with
`aws s3api get-object-lock-configuration`. `delete_attempts` and
`last_attempt_at` show the retry history; the sweep rotates failing
rows behind unattempted ones, so one locked object does not block the
queue. Do not delete the row or bypass the lock; the sweep retries
every cleanup tick.

### Durable orchestrator (DBOS) configuration and rollout (BOOP-530)

**Background.** The receiver's durable orchestrator runs DBOS Transact
in-process and stores its system tables in the receiver's own Postgres
database under the `dbos` schema (`ADR-WORKFLOW-B-02`, decision D1).
`apps/k8s/base/deployment.yaml` wires four env vars:

- `BOOP_ORCHESTRATOR_DBOS` — `"0"` (default off).
- `BOOP_DBOS_SYSTEM_DATABASE_URL` — `secretKeyRef` to the existing
  `boop-secrets` / `boop-db-url` key. **No new secret** is introduced,
  and no OpenBao or ExternalSecret change is required.
- `BOOP_DBOS_APPLICATION_NAME` — `"boop-receiver"`.
- `BOOP_DBOS_APPLICATION_VERSION` — `"phase1"`. Must stay identical
  across all receiver replicas; changing it mid-phase strands
  workflows parked under the previous version.

**`dbos` schema creation and permissions.** When
`BOOP_ORCHESTRATOR_DBOS=1`, `dbos.Launch` creates the `dbos` schema
and its system tables (including `dbos.workflow_status`) automatically
on first boot. The Postgres role in `boop-db-url` therefore needs
`CREATE` privilege on the receiver database (which the database owner
role in `chart/boop-db` holds by default). On a cluster that uses a
least-privilege role without database-level `CREATE`, pre-create the
`dbos` schema owned by the receiver role before enabling the flag:

```sql
CREATE SCHEMA IF NOT EXISTS dbos AUTHORIZATION <receiver_role>;
```

Immediately after `dbos.Launch`, the receiver verifies that
`dbos.workflow_status` is visible on its own `BOOP_DATABASE_URL`
connection (`VerifySystemDatabase`). Pointing
`BOOP_DBOS_SYSTEM_DATABASE_URL` at a second database fails boot loudly
so the `runs` row and the workflow enqueue can never split across two
databases.

**Boot verification.** With `BOOP_ORCHESTRATOR_DBOS=0` (the default),
no DBOS context starts and none of the lines below appear. With
`BOOP_ORCHESTRATOR_DBOS=1`, confirm the wiring from receiver logs
(never from the manifest alone):

```sh
kubectl logs deploy/boop-receiver -n dev-tools --tail=200 \
  | grep "the durable orchestrator"
```

Expected boot line (JSON structured log):

- Success: `the durable orchestrator is wired` with
  `application=boop-receiver`, `version=phase1`, and `schema=dbos`.
- Boot failure (receiver exits 1 before serving HTTP):
  `the durable orchestrator could not start` with `err` naming the
  cause (missing `BOOP_DBOS_SYSTEM_DATABASE_URL`, disabled data layer,
  DBOS launch/permission error, or `the durable orchestrator's system
database is not the receiver's database`).

Once booted, `GET /health` also probes the DBOS system tables
(`SystemDatabaseReachable`).

**Rollout and rollback.**

1. Confirm the receiver role can create (or already owns) the `dbos`
   schema and that every replica carries the same
   `BOOP_DBOS_APPLICATION_VERSION` (`phase1`).
2. Set `BOOP_ORCHESTRATOR_DBOS="1"` in the Deployment and roll out.
3. Verify `the durable orchestrator is wired` in the new pod's logs
   and a healthy `GET /health` response.
4. **Rollback:** set `BOOP_ORCHESTRATOR_DBOS="0"` and roll out. On
   SIGTERM the receiver gives the HTTP server 15 s and the DBOS drain
   10 s (inside the 30 s pod grace period; an overrun logs `the
durable orchestrator did not drain cleanly` and `the DBOS drain is
still running; the store is left open for the process exit`).
   Parked workflows stay `PENDING` in `dbos.workflow_status`; the
   `dbos` schema remains harmless while the flag is `"0"`, and
   workflows parked in `dbos` will not advance until the flag is
   re-enabled under the same `BOOP_DBOS_APPLICATION_VERSION`.

**Backup coverage.** The receiver's daily `pg_dump --format=custom`
snapshot (`boop-YYYY-MM-DD.dump`, see [Backup and retention after
BOOP-47](#backup-and-retention-after-boop-47)) passes no schema filter
or exclusion flags (`-n`/`--schema`/`-N`/`--exclude-schema`), so both
`public` and `dbos` are captured in the same consistent snapshot and
restored together by `pg_restore`.

**`BOOP_ORCHESTRATOR_DBOS` retirement criterion.** The flag is a rollout
switch, not a permanent dual-path architecture. Remove it once the
durable path has proven parity in production:

- **What has to be true for the flag to go:** `BOOP_ORCHESTRATOR_DBOS="1"`
  has run in production (`pugquilt`) for at least one full week of real
  review traffic with zero divergence between `dbos.workflow_status` and
  `runs.status` / console lifecycle timelines, at least one receiver
  restart survived with a parked review workflow resuming and completing
  on its runner's terminal POST, and no unrecovered orphaned runs or
  stuck Leases.
- **Who may remove it:** the maintainer, in one PR that deletes the
  `BOOP_ORCHESTRATOR_DBOS` env var, removes the legacy direct-Job
  ingress branch and legacy reconciler Job-creation / orphan-marking
  branches, and makes the DBOS orchestrator the sole review path. Never
  leave `BOOP_ORCHESTRATOR_DBOS="0"` in a manifest after cutover.
- **What must not happen:** do not remove the flag while any legacy
  `pr_pending_reviews` rows parked under `BOOP_ORCHESTRATOR_DBOS="0"`
  remain undrained, and record the soak verification evidence in the
  removal PR.

### Retrospective sampler (BOOP-99/BOOP-99)

A background loop picks completed review runs and dispatches a Job that
deep-dives each one for how effective the review was. **It ships disabled**
and stays that way until an operator sets `RETRO_SAMPLER_INTERVAL`.

| Env var                    | Default           | Meaning                                                                                                                                                                                                            |
| -------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RETRO_SAMPLER_INTERVAL`   | `0`               | Tick period. **`0` (or empty, or negative) disables the loop entirely** — the feature's default state is off. Floored at `1m`.                                                                                     |
| `RETRO_REPO_ALLOWLIST`     | `qubitquilt/boop` | Comma-separated `owner/name` entries the sampler may pick from. **The allowlist is the gate** — widening it is how you change the blast radius.                                                                    |
| `RETRO_MAX_PER_WINDOW`     | `20`              | Hard per-window candidate cap. Quotas are a 60/15/10/10/5 split of it across the five strata, floored at one each.                                                                                                 |
| `RETRO_MONTHLY_BUDGET_USD` | `5.00`            | **The backstop.** At or over this, the tick logs and dispatches nothing. A parse error falls back to the default, never to 0 — silently disabling a money ceiling on a typo is the one failure this cannot afford. |

#### Kill switch

```sh
# one line, no data loss — rows stay, the loop just stops
kubectl -n dev-tools set env deploy/boop-receiver RETRO_SAMPLER_INTERVAL=0
```

Nothing else is needed. There is no queue to drain and no partial state:
retrospective rows are already written, and the loop resumes exactly where
it left off when you set the interval back. Submission retries pause with the
loop: rows keep their `retry_after` and resume on the next tick once the
interval is restored.

#### Budget exhausted

The tick logs, once per tick:

```
INFO  retrospective budget exhausted  spent_usd=5.02 ceiling_usd=5
```

This is **not** an error and not a warning. The loop does nothing until
the calendar month rolls over — the query sums `started_at >= date_trunc('month', now())`.
If it trips every month, raise the ceiling or narrow the allowlist; do not
raise it blindly, because a retro that costs more than the review it
evaluates is not worth automating.

#### A row stuck at `running`

A retrospective Job is the **only** writer of its row, and it is excluded
from the K8s reconciler (BOOP-100), so a Job that is OOM-killed or evicted
leaves its row at `running` forever. The sampler tick sweeps anything older
than 15 minutes:

```sql
SELECT id, run_id, stratum, started_at FROM retrospectives
WHERE status = 'running' AND started_at < now() - interval '15 minutes';
```

If that query returns rows long after a tick, the loop is off — see the
kill switch above.

#### A retrospective failed at submission

The row is written before the Job is submitted, so a transient KMS or store
failure lands on the row rather than costing the sample. The sampler tick
re-attempts those rows (BOOP-442): three attempts in total, at least ten
minutes apart, and only inside the 24h sampling window and the current
`RETRO_REPO_ALLOWLIST`. A successful retry clears the submission failure and
returns it to `pending`, unless the Job has already advanced its status.
A Job `AlreadyExists` response counts as dispatched on both submission paths.
The update preserves runtime progress, including terminal runtime failures.

The retry claim reserves the row until `retry_after`, so overlapping samplers
cannot spend consecutive attempts at once. A crash leaves that reservation to
expire. If the final attempt's outcome was not recorded, the next pass checks
for its Job without making a fourth submission. A failed lookup leaves the
reservation in place for another check. No Job means a terminal failure.
A Secret collision does not count as an existing Job.

```sql
SELECT id, run_id, tenant_id, submit_attempts, retry_after, error
FROM retrospectives
WHERE status = 'failed' AND retry_after IS NOT NULL
ORDER BY retry_after ASC;
```

After the third failure `retry_after` is NULL and the row stays `failed`:
that is the terminal signal, and `error` holds the last real cause. A row at
`submit_attempts = 3` will not recover on its own; fix the tenant key or the
KMS, and only re-sample by hand if the reviewed run is still inside the
window. A run failure (a Job that started and died) never enters this set:
the submission path is the only writer of `retry_after`.

#### Empty themes

`GET /api/admin/retro-themes` returning nothing means, **in this order**:

1. the loop is off (`RETRO_SAMPLER_INTERVAL=0`, or the budget is spent);
2. the allowlist excludes every repo that actually runs reviews;
3. the rubric is emitting unaggregatable signatures — check
   `boop_retro_observations_total{subsystem=...}` in `/metrics`; a non-zero
   observation count with zero themes means the signatures are not
   repeating.

#### A high-frequency theme appears

**The loop does not change Boop.** A `high` observation naming a code
change is evidence to read, not a conclusion to apply. Before touching
anything:

1. read at least three sample retrospectives (`GET /api/admin/retrospectives/{id}`)
   and confirm they describe the same defect, not three different ones
   wearing one signature;
2. confirm the observation is about **Boop**, not the reviewed repo — the
   mechanical gate catches only paths, never prose (see the scope-drift
   alarm below);
3. confirm the evidence pointers resolve: an artifact filename that exists
   in RustFS, a findings row id that exists, a telemetry field with a real
   value;
4. then decide **by hand**, and file a ticket like any other change.

If it turns out to be a false positive, delete the theme row
(`DELETE FROM retro_themes WHERE signature = ...`), add the signature to
the rubric's list of known shapes, and let the next window re-aggregate.
Do not leave a false theme in the rollup: it will keep counting.

#### Scope drift

The rubric's platform-only rule ("every suggestion is a change to Boop")
is a **prompt line**, and prompt lines do not fail loudly when they stop
working — they quietly produce the output the feature exists to exclude.
Two mechanisms watch it:

- a mechanical gate in the runner drops any observation whose
  `suggested_change` names a path in the reviewed diff and not under a Boop
  tree, and drops any observation with no evidence;
- a **theme-frequency alarm** logs a `Warn` when the gate drops more than
  20% of a window's observations.

```
WARN  retro rubric appears to be drifting toward the reviewed repo  scope_violation_share=0.31 dropped=9 observations_kept=20
```

A warning means **the rubric text has stopped working** — read
`apps/k8s/base/runner-config/skills/boop/agents/retro.md`. Widening the
mechanical gate's path list is not the fix: a hard-coded list cannot know
about a new top-level directory, and a suggestion phrased as prose passes
every mechanical check while still being about the reviewed repo.

`boop_retro_scope_violations_total` at exactly `0` is not proof the gate is
broken — it is also what a healthy rubric looks like. To tell the two
apart, compare it against `boop_retro_observations_total`: a non-zero
observation count alongside zero drops means the gate has stopped firing.

#### Only `baseline` supports a population claim

The five strata are sampled 60/15/10/10/5, so the sample is **not** the
population. `run_failed` runs are 5% of the sample and 100% failures. The
API refuses an unfiltered `/api/admin/retro-themes` read with a 411, and
every list response carries `population_claim_supported`, which is true
only for `baseline`. If you are about to quote a number, check that flag
first — an unweighted average across strata is not a number, it is an
invitation to a wrong decision.
