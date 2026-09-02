# BOOP-220: k8s — RustFS StatefulSet + bucket + Object Lock ✓ landed

## Status

Landed as `b46a4cf` (squashed into PR #231, BOOP-220..231).
Image pin: `rustfs/rustfs:1.0.0`. No review feedback landed
in this batch (BOOP-220 was part of a feature squash; the
docs commit is the only reviewer-flagged item).

## Goal

Deploy RustFS in the cluster as the artifact store. The
`boop-artifacts` bucket exists with Object Lock in Compliance
mode and a default retention that is operator-tunable
(default 90 days) via a ConfigMap value.

## Sub-tickets

- 220a: add `apps/k8s/base/rustfs/` with `statefulset.yaml`,
  `service.yaml`, `pvc.yaml`, `configmap.yaml`, and
  `network-policy.yaml`. Three replicas for HA. Image pinned
  to a specific RustFS release tag (TBD at implementation
  time; operator picks the LTS build). RWO PVCs sized at
  500 GB per replica. StorageClass: cluster default (no
  `storageClassName` field); operator can override via
  `apps/k8s/overlays/pugquilt/kustomization.yaml` if the
  default cannot satisfy RWO 500 GB.
- 220b: bootstrap credentials from a new `rustfs-admin`
  Secret. Add the Secret to the `boop-secrets` ExternalSecret
  template so the receiver can read the access key and secret
  key under `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY`. The
  cluster operator generates the Secret with `mc admin user
  add`; the receiver never writes to it.
- 220c: bucket provisioner. A standalone `bootstrap-bucket`
  K8s Job in the `rustfs` namespace — NOT an init container
  on the receiver Deployment. Init containers re-run on every
  receiver restart; the bucket is permanent, so a one-shot
  Job is the right primitive. The Job uses the `rustfs-admin`
  credentials, checks for the `boop-artifacts` bucket, and
  creates it with Object Lock enabled if missing. Bucket
  policy: Compliance mode, retention from the ConfigMap
  (default 90 days), applied at object creation via the
  `x-amz-object-lock-retain-until-date` and
  `x-amz-object-lock-mode` headers. The Job is idempotent
  (`make` semantics: re-running is a no-op when the bucket
  exists with the right policy).
- 220d: NetworkPolicy in the `rustfs` namespace. Accept
  ingress on port 9000 from the `dev-tools` namespace
  (receiver + runner pods). Default-deny everything else.
  Block egress to `169.254.0.0/16` (IMDS) and to anything
  outside the cluster's pod CIDR.

## Files

- `apps/k8s/base/rustfs/statefulset.yaml` (new)
- `apps/k8s/base/rustfs/service.yaml` (new)
- `apps/k8s/base/rustfs/pvc.yaml` (new)
- `apps/k8s/base/rustfs/configmap.yaml` (new — bucket name +
  retention days; default `boop-artifacts` / `90`)
- `apps/k8s/base/rustfs/network-policy.yaml` (new)
- `apps/k8s/base/rustfs/bootstrap-bucket-job.yaml` (new —
  220c, standalone one-shot Job, NOT an init container)
- `apps/k8s/base/kustomization.yaml` (add the rustfs
  resources)
- `apps/k8s/overlays/pugquilt/kustomization.yaml` (add the
  base overlay; operator-tunable StorageClass override
  belongs here)
- `charts/boop-secrets/templates/external-secret.yaml`
  (add `rustfs-admin`)
- `apps/receiver/cmd/receiver/main.go` (read
  `RUSTFS_ENDPOINT`, `RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY`
  at startup; the receiver does NOT own the bucket —
  220c handles that)

## Exit criterion

`kubectl get pods -n rustfs` shows three running replicas.
`mc alias set local http://rustfs.rustfs.svc.cluster.local:9000
<access-key> <secret-key>` followed by
`mc ls local/boop-artifacts` returns the bucket.
`mc legalhold set --permanent local/boop-artifacts/test`
returns success. Attempting to delete an object with a future
retention date returns `AccessDenied`. A NetworkPolicy probe
from a pod outside the `dev-tools` namespace to port 9000
times out. After `kubectl delete job -n rustfs
bootstrap-bucket` and re-run, the Job exits 0 without
recreating the bucket (idempotency).

## Depends on

- BOOP-216

## Stack slot

12.

## Note

StorageClass: use the cluster's default StorageClass
(no `storageClassName` field on the PVC). The 500 GB × 3
replicas assumption gets verified at implementation time;
if the default can't satisfy RWO 500 GB, fall back to the
operator-tunable `apps/k8s/overlays/pugquilt/kustomization.yaml`
override (a name field on the PVC). The ticket does NOT
pin a specific StorageClass by name — that's the overlay's
job.

Retention period: 90 days is the documented default but is
operator-tunable via `BOOP_RUSTFS_RETENTION_DAYS` ConfigMap
value. Valid range 1-3650. Lower bounds (Compliance mode
still applies) keep storage costs predictable.

Bootstrap model: the `bootstrap-bucket` Job is independent of
the receiver Deployment's lifecycle. The receiver's only
involvement is reading `RUSTFS_ENDPOINT`, `RUSTFS_ACCESS_KEY`,
`RUSTFS_SECRET_KEY` from env (BOOP-221 onward). Putting the
bucket provisioning behind the receiver's init container
would couple the bucket's existence to the receiver pod's
restart cycle, which is wrong — the bucket is permanent
data, not a per-pod resource.

Image version: pinned at implementation time. Suggested
default is the latest RustFS LTS release at the time the
ticket is picked up. A drift-detection check (compare the
running image digest against the value the workflow tracks)
is out of scope here; covered by the future image-signing
ticket.