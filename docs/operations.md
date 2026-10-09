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
held by the (now-gone) holder's Job name. K8s never expires
Lease objects server-side — `leaseDurationSeconds` is a
contract between clients, not an API-server GC — and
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

**Prevention.** None — a process crash between the receiver
acquiring and the reconciler releasing is an inherent
window. The unblock is always the reconciler's release
(where it can fire) or the manual patch above; there is no
server-side expiry. The receiver's `MarkOrphanedRuns`
reconciler pass (QUB-135) marks the run row orphaned once
the Job TTL (1h after completion) has passed and the Job is
gone — that is the operator breadcrumb, not the unblock.

**Related tickets.** BOOP-214 (Lease + PVC provisioning),
BOOP-215 (cached-path checkout), BOOP-216 (this runbook
section), BOOP-300 (CoW-clone strategy that supersedes
Lease serialization once it becomes the throughput
bottleneck).

### SubmitJob waits on Lease (BOOP-216)

**Background.** A webhook submission against a tenant-repo
whose Lease is held by an in-flight review blocks until the
holder releases. `leaseAcquireMaxWait` is 5 min
(lease.go:70), but every caller passes the webhook's
8-second context (`webhookTimeout`, handler.go:492), so the
effective wait is 8s: a queued review fails with a 500
inside 8s and GitHub redelivers (with backoff). It does NOT
block the receiver for 30 min. The submitJob path emits a
structured `waiting on lease` log line so the run list
surfaces the queue depth.

**Symptoms.**

- `kubectl logs -n dev-tools deploy/boop-receiver` shows
  `waiting on lease boop-<tenant>-<owner>-<name>-lock`
  followed by `waiting on lease failed` and a 500 response.
- GitHub's webhook delivery retries the call after the
  receiver's 500 response.

**Why it happens.** Two reviews submitted while an earlier
one on the same repo is still in flight. The second
review's submitJob polls the Lease acquire (5s cadence)
until the webhook context expires; the holder's Job is
still running (e.g. a 25-min walkthrough on a slow
OpenRouter model).

**Recovery.** No operator action required. GitHub
redelivers, and the acquire resolves once the in-flight
review's terminal-Job reconciler pass releases the Lease.
If the wait is consistently > 10 min, file a ticket against
BOOP-300 — the Lease becomes the throughput bottleneck
once a single repo needs more than one concurrent review.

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
  `lease not provisioned; falling back to legacy work volume`
  (handler.go:1684).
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

### IngressRoute CR drift (BOOP-240)

The receiver's router controller reconciles one
`boop-webhook-<slug>` IngressRoute per tenant every 30s.
It treats already-exists as success and corrects drift by
delete + recreate (update/patch are not granted). If a
tenant's webhook 404s, check
`kubectl get ingressroute -n dev-tools | grep boop-webhook-`:
a missing CR means the tenants row is missing or the
controller cannot list CRs (RBAC drift); a stale host
matcher fixes itself on the next tick.

### RustFS artifact presign 503s (BOOP-220/221)

The presign trio (`/api/runs/{id}/artifacts/presign`,
`/index`, `/presign-get`) returns 503 while
`RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` are unset — the
preset shape of a fresh deployment before the
`rustfs-admin` Secret has been populated. The startup log
line (`rustfs` with `credentials_set=false`,
main.go:323-331) shows the state without firing a webhook.
Populate the Secret and restart; the endpoints recover
without any other action.

### Per-Job token rotation

Runner POSTs authenticate with a per-Job HMAC token minted
from `BOOP_JOB_TOKEN_SECRET` (in `boop-secrets`), scoped to
the Job name and expiring at the Job's
`activeDeadlineSeconds` + grace (5 min). Verification is
stateless against the receiver's current secret, so
rotating the secret requires a receiver restart, and the
restart invalidates tokens held by in-flight runners —
their final telemetry/status POSTs will 401 until a
re-delivery or rerun. Rotate only when a token leak is
suspected, and expect to requeue in-flight reviews.
### Granting platform admin (BOOP-337)

Nothing to seed. Admin admission is GitHub **org ownership**:
the callback calls `GET /orgs/qubitquilt/memberships/{user}` with
the signer's own access token and admits only `role == "admin"`. To
grant someone admin, make them an owner of the `qubitquilt` org on
GitHub. To revoke, demote them there. There is no `platform_admins`
row to insert and no IdP client to configure.

The receiver 503s `/auth/admin/login` until the admin session
secret and the platform GitHub OAuth credentials are present — see
[secrets.md](./secrets.md#admin-sso-surface-boop-279-boop-337). An
authenticated non-owner gets a receiver-rendered 403 page and never
reaches the admin console.

`platform_admins` still exists and is still worth knowing about,
but it is **no longer the admission source**:

- It backs the settings UI at
  `GET/POST/DELETE /api/admin/settings/admins` (BOOP-287e, audited
  `admin.grant` / `admin.revoke`), so its rows are a managed list.
- Those rows grant nothing at login. An owner with no row signs in;
  a non-owner with a row still gets the 403.
- Whether the table is deleted or repurposed as an explicit
  deny-list is a separate decision.

Revoking an admin's access therefore means changing their GitHub org
role. Their existing `boop_admin_session` cookie keeps verifying
until it expires (24h), because the claim is mint-time state. For an
immediate cutoff, rotate `BOOP_ADMIN_SESSION_JWT_SECRET` — that
invalidates every admin cookie at once (and only admin cookies;
`BOOP_SESSION_JWT_SECRET` is a separate key and tenant sessions are
untouched).

### Offboarding a tenant (BOOP-286)

The tenant-detail page's danger zone (or `DELETE
/api/admin/tenants/<id>` directly) offboards a tenant: the
receiver pauses the tenant, deletes the `boop-webhook-<slug>`
IngressRoute CR and the tenant's repo PVCs + Leases (the
RBAC role has carried the delete verbs since BOOP-214/240
for exactly this), stamps `tenants.offboarded_at/offboarded_by`,
and audits `tenant.offboard`. The tenant row is NOT deleted —
run + audit history survives; a webhook from an offboarded
tenant acks 202 `ignored / tenant offboarded` after HMAC
verify (GitHub stops retrying; the delivery is dropped).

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

### Feature-flag rollout semantics (BOOP-287)

The settings page's flags toggle rows in `feature_flags`
(`(tenant_id, flag_key)` PK, `enabled`, `rollout_pct`,
migration v18). At submit time — AFTER the cap gates and
BEFORE the Job spec is built — the receiver resolves the
tenant's enabled rows against the run's bucketed user hash
(trigger GitHub user id % 100; 0 when absent, so a 100%
rollout reaches legacy-path runs too) and stamps the
resolved set into the Job's `BOOP_FEATURE_FLAGS_JSON`
env var. The runner's `src/lib/flags.ts` zod-parses the
map (absent/malformed = empty set; a broken stamp must
never fail a review). Semantics:

- `enabled=false` or a deleted row = the flag is invisible
  on the next Job — toggles apply without a receiver
  restart.
- `rollout_pct=N` reaches bucket `< N` only: 100 = everyone,
  0 = nobody (even enabled). The bucket is stable per user,
  so a mid-rollout percentage change moves users between
  cohorts but never flickers within a run.
- Flags affect runner behavior ONLY — never receiver
  routing (the resolution precedes the spec build by
  contract; the receiver's webhook path is flag-blind).

### Offline vs online reviews (BOOP-289)

Two review paths exist; they are metered differently on
purpose.

| | `boop prs review` (online) | `bun run review` (offline) |
|---|---|---|
| Where it runs | Through the receiver, as a K8s Job | Locally, next to the runner code |
| Auth | The user's session (loopback OAuth) | The operator's `gh auth` token + their OpenRouter key |
| Metered | Yes — counts against the tenant's daily cap and budget | No — no tenant is involved |
| Config used | The tenant's runner image, budget, persona, lenses | The operator's local checkout and keys |
| Run history | Stored on the tenant (visible in the UI, billed) | Nowhere — the output is local only |

Use `boop prs review` for anything that should be tracked,
billed, or visible to the tenant. Use `bun run review` for the
operator's own throwaway reads on their homelab PRs. The two
share the runner pipeline (`apps/runner/src/index.ts` +
`scripts/artifact-writer.ts`); `bun run review` sets
`BOOP_LOCAL_REVIEW=1` and never contacts the receiver.

### Backup and retention after BOOP-290

The store is Postgres. The receiver's retention loop prunes
expired runs and runs `ANALYZE runs` on the 5-minute tick;
Postgres' autovacuum reaps the dead tuples on its own schedule,
so the old WAL-checkpoint / incremental-vacuum knobs are gone.

The in-process backup loop writes `pg_dump --format=custom`
snapshots (`boop-YYYY-MM-DD.dump`) to the /backups PVC daily and
prunes past the `BACKUP_KEEP` window. Restore:

```sh
gunzip -c boop-YYYY-MM-DD.dump  # not needed for custom format
kubectl -n dev-tools exec -i boop-db-0 -- \
  pg_restore --dbname=$POSTGRES_DB --clean --if-exists \
  < boop-YYYY-MM-DD.dump
```

`DB_VACUUM_INTERVAL` is accepted but ignored (kept so old
deployment manifests boot); the value does nothing since BOOP-290.
