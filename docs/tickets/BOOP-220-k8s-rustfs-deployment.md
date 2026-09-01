# BOOP-220: k8s — RustFS StatefulSet + bucket + Object Lock

## Goal

Deploy RustFS in the cluster as the artifact store. The
`boop-artifacts` bucket exists with Object Lock in Compliance
mode and a 90-day default retention.

## Sub-tickets

- 220a: add `apps/k8s/base/rustfs/` with `statefulset.yaml`,
  `service.yaml`, `pvc.yaml`, `configmap.yaml`, and
  `network-policy.yaml`. Three replicas for HA. Image pinned
  to a specific RustFS release tag. RWO PVCs sized at 500 GB
  per replica (operator-tunable via
  `apps/k8s/overlays/pugquilt/kustomization.yaml`).
- 220b: bootstrap credentials from a new `rustfs-admin`
  Secret. Add the Secret to the `boop-secrets` ExternalSecret
  template so the receiver can read the access key and secret
  key under `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY`. The
  cluster operator generates the Secret with `mc admin user
  add`; the receiver never writes to it.
- 220c: bucket provisioner. A small init container in the
  receiver Deployment checks for the `boop-artifacts` bucket
  and creates it with Object Lock enabled if missing. Bucket
  policy: Compliance mode, retention 90 days, applied at
  object creation via the `x-amz-object-lock-retain-until-
  date` and `x-amz-object-lock-mode` headers.
- 220d: NetworkPolicy in the `rustfs` namespace. Accept
  ingress on port 9000 from the `dev-tools` namespace
  (receiver + runner pods). Default-deny everything else.
  Block egress to `169.254.0.0/16` (IMDS) and to anything
  outside the cluster's pod CIDR.

## Files

- `apps/k8s/base/rustfs/statefulset.yaml` (new)
- `apps/k8s/base/rustfs/service.yaml` (new)
- `apps/k8s/base/rustfs/pvc.yaml` (new)
- `apps/k8s/base/rustfs/configmap.yaml` (new)
- `apps/k8s/base/rustfs/network-policy.yaml` (new)
- `apps/k8s/base/kustomization.yaml` (add the rustfs resource)
- `apps/k8s/overlays/pugquilt/kustomization.yaml` (add the
  base overlay)
- `apps/receiver/cmd/receiver/main.go` (init-container hook
  for bucket provisioning)
- `charts/boop-secrets/templates/external-secret.yaml`
  (add `rustfs-admin`)

## Exit criterion

`kubectl get pods -n rustfs` shows three running replicas.
`mc alias set local http://rustfs.rustfs.svc.cluster.local:9000
<access-key> <secret-key>` followed by
`mc ls local/boop-artifacts` returns the bucket.
`mc legalhold set --permanent local/boop-artifacts/test`
returns success. Attempting to delete an object with a future
retention date returns `AccessDenied`. A NetworkPolicy probe
from a pod outside the `dev-tools` namespace to port 9000
times out.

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