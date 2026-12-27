# Infrastructure Map

What Boop runs on, what it talks to, and what breaks when a
dependency is down. This is the one-page map; the scoped docs
hold the detail. Component internals live in
[architecture.md](./architecture.md); credentials in
[secrets.md](./secrets.md); day-2 procedures in
[operations.md](./operations.md).

## The map

```
                 ┌────────────────────────── GitHub ──────────────────────────┐
                 │  App webhooks (per tenant)      REST API + git (clone)     │
                 └───────────┬──────────────────────────────▲─────────────────┘
                             │ HTTPS                        │ HTTPS
                             ▼                              │
                    ┌──────────────┐   Traefik IngressRoute │
                    │   Traefik    │   boop-webhook-<slug>  │
                    │  (edge,      │   CRs, rate-limit +    │
                    │   any ns)    │   body-limit middle-   │
                    └──────┬───────┘   wares                │
                           │ :8080                          │
                           ▼                                │
┌──────────────────────────────── dev-tools namespace ──────┼──────────────────┐
│  ┌────────────────────┐   Jobs, Leases, PVCs,             │                  │
│  │  boop-receiver     │   IngressRoutes, PriorityClasses  │                  │
│  │  (Deployment, 1×)  │──────────────┐                    │                  │
│  │  - webhook routing │              ▼                    │                  │
│  │  - session + RBAC  │      ┌──────────────┐             │                  │
│  │  - pricing tier    │      │  K8s API     │─────────────┘                  │
│  │  - Postgres (boop-db)│      └──────────────┘                                │
│  └───────┬────────────┘                                                       │
│          │ :8080 (telemetry/status/heartbeat POSTs, presign)                  │
│          ▼                                   review Pod (Job, app=boop)      │
│  ┌───────────────┐   git + API   ┌──────────────────────────────┐             │
│  │  boop-runner  │◀─────────────▶│  GitHub · OpenRouter (LLM)   │             │
│  │  (1 pod/PR)   │               └──────────────────────────────┘             │
│  └───────────────┘                                                            │
│        │                       ┌────────────────────────────────────┐         │
│        └── presign PUT ───────▶│  RustFS (rustfs namespace)         │         │
│                                │  StatefulSet + PVC, artifacts      │         │
│  ┌───────────────┐             └────────────────────────────────────┘         │
│  │ Postgres      │  runs, tenants, config, feedback, prs, audit              │
│  └───────────────┘                                                            │
└───────────────────────────────────────────────────────────────────────────────┘
                             ▲
                    ┌────────┴─────────┐
                    │  OpenBao (ESO)   │  ClusterSecretStore → boop-secrets,
                    │  credentials     │  rustfs-admin; boot-required env
                    └──────────────────┘
```

## In-cluster inventory

| Component                                          | Kind                                                      | Namespace                  | Purpose                                                                                                                                                                     | Detail                                                             |
| -------------------------------------------------- | --------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `boop-receiver`                                    | Deployment (1 replica) + Service + PVCs                   | `dev-tools`                | Webhook entry, tenant API, Job submitter, Lease/onboarding/router controllers, store                                                                                        | [receiver.md](./receiver.md)                                       |
| Review pods                                        | Job (`app=boop`), 1 per PR                                | `dev-tools`                | The review pipeline                                                                                                                                                         | [runner.md](./runner.md)                                           |
| `boop-receiver` / `boop-job`                       | ServiceAccounts                                           | `dev-tools`                | Receiver RBAC (jobs/leases/pvcs/configmaps/ingressroutes); Job SA needs nothing                                                                                             | [deployment.md](./deployment.md#base)                              |
| `default-deny-all` + `allow-{dns,receiver,runner}` | NetworkPolicies                                           | `dev-tools`                | Egress allowlist; IMDS blocked for runners                                                                                                                                  | Below                                                              |
| `boop-low` / `boop-medium` / `boop-high`           | PriorityClasses                                           | cluster                    | Tenant tier → preemption class (BOOP-20)                                                                                                                                    | [pricing.md](./pricing.md)                                         |
| Postgres (`boop-db`) + backups                     | StatefulSet + in-process loop                             | `dev-tools`                | Store of record (BOOP-47); daily `pg_dump` snapshots, keep 30                                                                                                               | [receiver.md](./receiver.md#retention-backup-and-background-loops) |
| `boop-runner-config`                               | ConfigMap                                                 | `dev-tools`                | SKILL.md + 30-skill catalog + persona (≤1 MB)                                                                                                                               | [skills.md](./skills.md)                                           |
| RustFS                                             | StatefulSet + PVC + bootstrap-bucket Job                  | `rustfs`                   | S3-compatible artifact store (BOOP-17)                                                                                                                                      | [operations.md](./operations.md)                                   |
| `boop-webhook-<slug>`                              | Traefik IngressRoute CRs                                  | `dev-tools` (managed)      | Per-tenant webhook routing, created by the receiver's controller (BOOP-22)                                                                                                  | [receiver.md](./receiver.md)                                       |
| Traefik middlewares                                | Middleware CRs                                            | overlay                    | Rate limit + body cap on the webhook edge                                                                                                                                   | [deployment.md](./deployment.md#overlayspugquilt)                  |
| `backup-cronjob.yaml`                              | CronJob (not scheduled)                                   | `dev-tools`                | Alternative to the built-in backup loop; present in `base/` but **not** in `kustomization.yaml` resources                                                                   | [deployment.md](./deployment.md#base)                              |
| `gha-cache-server`                                 | Deployment (1 replica) + Service + 2 PVCs + NetworkPolicy | `ci-cache` (homelab-infra) | In-cluster CI cache server (BOOP-347) for the ARC runners that execute this repo's CI; `actions/cache` traffic transparently lands on NFS instead of GitHub's cache service | Below and [development.md](./development.md#ci-caching)            |

## External dependencies

| Dependency                     | Used for                                         | Who talks to it                      | Failure signature                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Recovery                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | ------------------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub (webhooks + REST + git) | PR events, install onboarding, token mint, clone | Receiver (REST), runner (git + REST) | HMAC 401s; token-mint 502/500; clone/`git fetch` failure fails the Job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | GitHub auto-redelivers webhooks; re-run via `boop runs rerun` or new SHA                                                                                                                                                                                                                                                                                          |
| OpenRouter                     | All LLM calls                                    | Runner only                          | 429/5xx → SDK-native retries (Retry-After honored, 6-min window, `BOOP_OPENROUTER_RETRY_WINDOW_MS`); 402 is out of the SDK matrix — permanent 402 (`limit_source: openrouter_credits`) fails on the first attempt with a credit-naming status comment (no stage retries; at the narrator only, the experts' findings post as a synthesized partial review instead), transient 402 (`in_flight_budget_exhausted`) retries in the runner's SDK wrapper (Retry-After honored, same window); exhausted → timeout-kill; `OpenRouter completion failed (402): <body>` in runner log; body fields preserved in the run's `expert_failure` artifact (kind `expert_failure`, uploaded at failure time — BOOP-433) | Review fails visibly in the status thread within minutes; a permanent credit exhaustion names the cause in the failure comment (or, at the narrator, in the partial review) instead of stalling to the Job deadline; transient 402 partial-failure still ships experts' findings; see [operations.md](./operations.md#openrouter-account-out-of-credits-boop-387) |
| OpenBao + External Secrets     | Source of truth for credentials                  | ESO controller (not pods)            | New pods start without updated Secrets; existing Secret values persist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Fix OpenBao, force-sync the ExternalSecret; see [secrets.md](./secrets.md)                                                                                                                                                                                                                                                                                        |
| Traefik                        | Webhook ingress edge                             | Receiver (via IngressRoute)          | Deliveries fail at GitHub's side → redeliveries pile up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Check IngressRoute CRs + middlewares; see [operations.md](./operations.md)                                                                                                                                                                                                                                                                                        |
| RustFS                         | Artifact object store                            | Receiver (presign), runner (PUT)     | Presign 503 when `rustfs-admin` Secret unpopulated; runner circuit-breaks after 3 failures                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Reviews continue; artifacts for those runs are lost; see [operations.md](./operations.md)                                                                                                                                                                                                                                                                         |
| K8s API server                 | Jobs, Leases, PVCs, IngressRoutes, dedup         | Receiver only                        | Webhook 500s within the 8s context; nothing schedules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | GitHub redelivers once the API recovers                                                                                                                                                                                                                                                                                                                           |
| OpenBao Transit                | Tenant secret reads/writes                       | Receiver (KMS), boot backfill        | Webhook verification 5xx; boot stops if the legacy-plaintext backfill cannot seal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Restore OpenBao and restart the receiver; do not switch to `noop`                                                                                                                                                                                                                                                                                                 |

KMS is pluggable: `BOOP_KMS_PROVIDER=noop` is the dev/CI identity and
leaves tenant secrets **plaintext**; production uses
`openbao-transit`, with the transit key in OpenBao and the receiver
holding an encrypt/decrypt token. See
[secrets.md](./secrets.md#kms). A first boot on a real provider seals
legacy plaintext rows before serving, and a boot under `noop` fails when
the database already holds sealed rows (they would be unreadable).

## What breaks when X is down

| Outage                        | User-visible effect                                                | Platform effect                                                                                                                                                                                                                                                               | Operator action                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub API                    | No new reviews; comment triggers fail                              | Token mint 502 on the webhook path; Job failures on clone                                                                                                                                                                                                                     | Nothing to do in-cluster; GitHub status page; redeliveries recover                                                                                                                                               |
| OpenRouter                    | Reviews stall then fail (❌)                                       | SDK retries inside the 6-min window; per-stage timeouts fire (10-min walkthrough / 15-min expert)                                                                                                                                                                             | Check provider status; `BOOP_OPENROUTER_MODEL_FALLBACKS` only helps for model-level outages                                                                                                                      |
| Traefik / edge                | Webhooks never arrive                                              | No 401s, no logs — silence                                                                                                                                                                                                                                                    | GitHub's recent-deliveries tab shows failing pings; check IngressRoute CR drift                                                                                                                                  |
| K8s API                       | Webhooks 500 (GitHub redelivers)                                   | No new Jobs; Leases unreleased until reconciler runs again                                                                                                                                                                                                                    | Wait for API recovery; then check stale Leases per [operations.md](./operations.md)                                                                                                                              |
| OpenBao                       | Only affects new pods                                              | Running pods keep env; a receiver restart without the Secrets fails at boot                                                                                                                                                                                                   | Restore OpenBao, force-sync ESO, then roll the Deployment                                                                                                                                                        |
| Postgres down                 | Dashboard/store endpoints 503; init container blocks receiver boot | Per-tenant webhooks 404 before HMAC verify — the slug lookup reads the store first, so no Jobs submit and GitHub keeps redelivering; only `/webhook/legacy` degrades to Job-name dedup. Telemetry POSTs fail                                                                  | Check pod events for `db-wait`; restore from backups if lost, then redeliver failed deliveries from GitHub                                                                                                       |
| RustFS                        | Artifacts missing for new runs                                     | Presign 503 → runner circuit-breaks, review completes                                                                                                                                                                                                                         | Populate `rustfs-admin` keys; see [operations.md](./operations.md)                                                                                                                                               |
| DNS                           | Everything network fails                                           | Probes kill the receiver pod; Jobs fail on first fetch                                                                                                                                                                                                                        | Check CoreDNS + `allow-dns` policy                                                                                                                                                                               |
| Receiver itself               | Webhooks 500 (redelivered)                                         | Runner POSTs fail (`dashboard post error`) but reviews finish                                                                                                                                                                                                                 | `kubectl rollout status`; reviews are self-contained once submitted                                                                                                                                              |
| `gha-cache-server` (BOOP-347) | Nothing user-visible                                               | CI jobs lose cache hits: every run re-downloads pnpm stores and browsers from public CDNs and Go modules from the proxy — slower CI, **not** failed builds. Artifact passthrough proxies through the server, so a hard outage can also break `upload-artifact` while it lasts | Pod runs in `ci-cache` (homelab-infra, `pugquilt-dev-tools-github-runner` ArgoCD app). Restart it; caches are disposable (SQLite on local-path, payloads on NFS), a lost volume only costs a wave of cold caches |

## Storage and lifecycle

- **Postgres (BOOP-47)** (`BOOP_DATABASE_URL`) — schema v20, the
  store of record. In-cluster: the `chart/boop-db` StatefulSet.
  Retention: runs pruned by `started_at` after 365 days
  (`DefaultRetention`, env `DB_RETENTION`), 5-min cleanup tick,
  `ANALYZE runs` after each prune (autovacuum owns space
  reclamation). Backups: daily `pg_dump --format=custom` snapshot
  (`BACKUP_DIR`, default `/backups`), keep last 30 (`BACKUP_KEEP`).
  Loops run inside the receiver process. DB run retention is global;
  `tenant_config.retention.artifact_days` extends the blob window, not
  the run-row window.
- **RustFS artifacts** — object retention via
  `RUSTFS_BUCKET_RETENTION_DAYS` (default 90), with
  `tenant_config.retention.artifact_days` and a per-artifact override
  able to extend it. A `blob_retention` ledger row is written with each
  artifact; the retention tick deletes objects past their Compliance
  retain-until and keeps a tombstone for the run-retention window.
- **Runner streams** — per-stage LLM streams under
  `<outDir>/streams/<runId>/<stage>/` (BOOP-65); lifetime = the Job
  pod's (TTL 1 h after finish). Not uploaded anywhere. Local-mode
  only today: the sinks enable only when `BOOP_STREAMS_DIR` is set
  (`index.ts`), and the workflow force-disables them whenever a
  GitHub App identity is present (`workflow.ts` force-nulls
  `streamsDir`) — production K8s runs write no streams.

## RustFS pool staging (BOOP-397)

The standalone `apps/k8s/base/rustfs` build now declares two storage
identities. The dedicated `pugquilt-dev-tools-boop-rustfs` ArgoCD
Application deploys that directory, not the receiver's parent base.

- `rustfs` remains the legacy three-pod store. Its StatefulSet, claims,
  ClusterIP Service selector, and configured live endpoint are unchanged.
- `rustfs-ec` is a new four-replica StatefulSet with fresh
  `data-rustfs-ec-{0,1,2,3}` claims, each requesting 500Gi RWO.
  One `RUSTFS_VOLUMES` expression names all four pods through
  `rustfs-ec-headless.rustfs.svc.cluster.local:9000/data`.
  `RUSTFS_STORAGE_CLASS_STANDARD=EC:2` specifies two data and two parity
  shards in one four-drive erasure set. This costs twice the object size
  and allows reads with two unavailable drives; write quorum still needs
  three drives. Separate claims do not prove independent physical failure
  domains, especially with a shared storage backend.
- The headless Service publishes peer DNS before readiness; parallel pod
  creation avoids waiting for the first pod to form a pool alone.
  The separate `rustfs-ec` ClusterIP selects only new pool pods.
- `allow-rustfs` covers both identities, preserving namespace-local TCP
  9000 ingress/egress and existing dev-tools and tunnel ingress. The
  bootstrap Job targets the new ClusterIP explicitly. The live ConfigMap
  endpoint still points at the legacy Service.

The image remains `rustfs/rustfs:1.0.0`. Configuration was checked against
[official volume syntax](https://docs.rustfs.com/en/reference/cli), the
[1.0.0 pool-layout guide](https://github.com/rustfs/rustfs/blob/1.0.0/docs/testing/pool-layout-compatibility.md),
and the release's
[parity configuration](https://github.com/rustfs/rustfs/blob/1.0.0/crates/ecstore/src/config/storageclass.rs).
The non-root and read-only security contexts remain unchanged. New pods
send logs to stdout instead of the image's unwritable `/logs` default.

This is pool staging, not migration or cutover. BOOP-398 owns moving
legacy objects and switching the live path. The maintainer must complete
[pool verification](./operations.md#rustfs-erasure-pool-verification-boop-397)
after deployment before BOOP-397 can close.

BOOP-398 tooling is a manual copy Job under
`apps/k8s/base/rustfs/migration/` (not a kustomization resource, so ArgoCD
never applies it) plus the
[migration runbook](./operations.md#rustfs-legacy-to-ec-migration-boop-398).
It does not flip the legacy Service selector or the live endpoint; cutover
is a separate later change described in the runbook.

## Network posture (NetworkPolicy, `dev-tools`)

1. `default-deny-all` — no ingress, no egress for any pod.
2. `allow-dns` — kube-dns UDP/TCP 53 for every pod.
3. `allow-receiver` — ingress from any namespace on 8080 (Traefik);
   egress to the K8s API (443/6443) and the `api.github.com` ranges
   for token mints + PR fetches.
4. `allow-runner` — egress to the receiver pod on 8080 (telemetry +
   presign), and to the world on 443/80 **except** the RFC 3927
   link-local block, which kills cloud IMDS credential theft.

Runners never call the K8s API; the receiver never clones git.

## Credential flow

OpenBao `secret/dev-tools/boop` → ExternalSecret → K8s Secret
`boop-secrets` → receiver env → Job env (per-Job HMAC token minted
from `BOOP_JOB_TOKEN_SECRET`; GitHub + OpenRouter creds mounted as
0400 files). Boot-required: `BOOP_JOB_TOKEN_SECRET`,
`BOOP_SESSION_JWT_SECRET`; warned if empty: `BOOP_PLATFORM_ADMIN_IDS`.
Full inventory + rotation: [secrets.md](./secrets.md).

## Runner isolation (gVisor)

Runner Jobs can run under a userspace kernel (gVisor) instead of the
host's. The class is `apps/k8s/base/runtimeclass-gvisor.yaml`
(handler `runsc`), and the receiver stamps it on a runner pod only
when `BOOP_RUNNER_ISOLATION=1`.

**The overhead ceiling: 10%.** The median wall clock of the same
workload under gVisor must be at most **1.1x** the wall clock under
`runc` on the same node, and the pod's start latency must not grow by
more than **5s** at p99. The measurement is
`apps/runner/scripts/gvisor-compat.ts` (BOOP-568). A run that breaches
the ceiling does not ship: the flag stays off, and the class exists
with nothing pointing at it. A review that crosses its
`activeDeadlineSeconds` because the sandbox is slower converts an
isolation win into a review failure.

**The node dependency.** The class is useless without a node that
accepts the shim. A node needs the `runsc` binary and containerd's
`containerd-shim-runsc-v1`, and it carries the label
`boop.qubitquilt.dev/gvisor=true`. The class schedules on that label,
and the receiver stamps the same label as the Job's node selection,
so a node that cannot run the runner is excluded rather than tried.
The install path is an operator step:
[operations.md](./operations.md#gvisor-node-install-boop-566).

**The results artifact.** The compatibility run writes
`docs/references/<date>-gvisor-compat-results.md`, one row per check
with the measured value and a PASS, FAIL or UNVERIFIED. The first run
is
[2026-11-19-gvisor-compat-results.md](./references/2026-11-19-gvisor-compat-results.md):
the verdict is FAIL. Four checks failed and four are unverified,
because the probe pod never left `ContainerCreating` on the node that
carried the shim, so the two numbers that decide the rollout were
never taken.

Two cells of that record predate the current verdicts. Row 5's status
is FAIL, where a comparison that was never taken is UNVERIFIED today;
its Observed cell says the comparison could not be measured, and its
Detail cell shows the 0ms that no measurement produced. Row 6's
Observed cell says the shell could not read the per-Job token file,
where its Detail cell shows the probe pod never started: the Detail
cell is the record of what happened, and the Observed cell is the
conclusion the older wording drew from it. The verdicts now say "the
comparison could not be measured" and "the probe did not run" for
those cases, and the record is left as the run wrote it.

**State on 2026-11-20.** The `gvisor` RuntimeClass exists, in the
manifests and in the cluster (`kubectl get runtimeclass gvisor` lists
it, handler `runsc`). No node accepts the shim: the arm64 build of
gVisor supports 4K and 64K page granules, and this cluster's arm64
nodes run a 16K-page kernel (`getconf PAGE_SIZE` reports 16384
there, 4096 on the x86-64 node), so the shim aborts at startup. The
install on `qubit-quilt-node-4` was rolled back and the node label
removed. The flag ships off.

The ceiling above is stated, not met: the overhead and the start
latency were never measured, because no pod ran under the sandbox.
The record marks the overhead row FAIL and the start-latency row
UNVERIFIED, each with an Observed cell reporting that nothing could
be measured; today's verdicts mark both UNVERIFIED. The two numbers
stay open until a node with 4K pages runs the compatibility script.

## Cluster surfaces

- **pugquilt (home):** kustomize, `apps/k8s/overlays/pugquilt`,
  digest-pinned images, ArgoCD-managed. The battle-tested path.
- **Other clusters:** `chart/boop` Helm chart (alpha, PR #211) —
  wraps the base manifests; the per-PR review Job is intentionally
  not templated. See [deployment.md](./deployment.md#helm-chart).

## Known infra gaps

1. `BOOP_SESSION_JWT_SECRET` is boot-required but referenced by zero
   manifests — the receiver cannot boot as manifested. Documented in
   [secrets.md](./secrets.md); needs an ExternalSecret key + Deployment env.
2. `backup-cronjob.yaml` is not in `kustomization.yaml` resources —
   only the receiver's in-process backup loop runs.
3. The runner artifact-upload module (BOOP-19) is not wired into the
   workflow; RustFS + presign endpoints are live but unused end-to-end.
4. `GET /metrics` is exposed but nothing scrapes it — no
   ServiceMonitor, dashboards, or alerts exist yet (BOOP-71 covers
   export dedupe only).

## See also

- [architecture.md](./architecture.md) — components and request lifecycle.
- [deployment.md](./deployment.md) — how this gets deployed and upgraded.
- [secrets.md](./secrets.md) — credentials and rotation.
- [operations.md](./operations.md) — runbooks for Lease, IngressRoute, RustFS.
- [pricing.md](./pricing.md) — tiers → PriorityClass + caps.
