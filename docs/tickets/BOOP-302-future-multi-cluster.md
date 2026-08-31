# BOOP-302: future — multi-cluster rollout + per-cluster KMS

## Goal

Add a second cluster (e.g. `pugquilt-eu`) and prove the
multi-tenant conversion works across clusters. Each cluster
gets its own KMS provider, its own RustFS StatefulSet, and its
own Traefik IngressRoute controller. The receiver code stays
single-tenant-aware; the deployment topology becomes
multi-cluster.

## Status

Out of scope for the current stack. The homelab cluster
(`pugquilt`) is the only one after the landed stack ends at
BOOP-289. Listed so the design stays visible.

## Sketch

- 302a: add `apps/k8s/overlays/pugquilt-eu/` with the
  cluster-specific overrides (StorageClass, node selectors,
  Traefik cert, KMS provider URL). Reuse everything from
  `apps/k8s/base/`.
- 302b: per-cluster KMS in
  `apps/receiver/internal/kms/envelope.go`. The provider
  interface from BOOP-212d already supports per-cluster
  configuration; wire the `BOOP_KMS_PROVIDER_URL` env var
  per cluster.
- 302c: cross-cluster artifact replication. The runner on
  `pugquilt-eu` uploads to its own RustFS. Cross-cluster
  reads go through a signed-URL proxy in the receiver (a new
  `apps/receiver/internal/artifacts/cross_cluster.go`).
- 302d: dashboard tenant routing. The tenant UI picks the
  right cluster from the JWT's `iss` claim. Add a
  `cluster_id` to the tenant row + the JWT.
- 302e: ArgoCD ApplicationSet per cluster. The receiver
  app-of-apps now manages `pugquilt` and `pugquilt-eu` from
  the same source repo.

## Depends on

- BOOP-288 (single-cluster UI replacement ships first)
- BOOP-301 (Cosign-verified images are the prerequisite for
  cluster-by-cluster rollout)

## Risk

Network latency between clusters determines the UX. If
`pugquilt-eu` needs to read an artifact uploaded on
`pugquilt`, the cross-cluster proxy adds RTT. Document the
expectation that tenants are bound to one cluster for write
traffic; cross-cluster is read-only.