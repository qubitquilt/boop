# RustFS public endpoint — operator reference

This directory contains the k8s manifests an operator needs to add to
make BoopPr artifact downloads reachable from the open internet. They
are not part of the `kustomize build apps/k8s/overlays/pugquilt/`
output (they don't ship from this repo); they live here as a
reference for whoever owns the cluster repo.

## Why these files

The receiver's presigned GET URLs are signed against the configured
`RUSTFS_PUBLIC_ENDPOINT` (see `apps/receiver/internal/artifacts/`
for the signing path). For the URL to resolve from a browser, three
things have to line up:

1. **The hostname exists in DNS** (CNAME to the Cloudflare tunnel).
   The `strrl.dev/cloudflare-tunnel-ingress-controller` adds this
   automatically when it sees the hostname in a K8s Ingress.

2. **The K8s Ingress has a rule for the hostname** that routes to
   the rustfs Service. This is the gate the
   cloudflare-tunnel-ingress-controller watches. The existing
   `boop` ingress lists 7 hostnames; the operator adds the 8th.

3. **The rustfs Service is reachable from the K8s Ingress
   backend.** K8s Ingress backends must live in the same namespace
   as the Ingress. The rustfs StatefulSet is in the `rustfs`
   namespace, the boop Ingress is in `dev-tools`. A headless
   Service shim in `dev-tools` with manual EndpointSlice pointing
   to the rustfs pod IPs bridges the gap.

## Files

- `k8s-ingress-addition.yaml` — the K8s Ingress rule to add to the
  cluster repo's `boop` ingress. Apply via `kubectl apply` or commit
  to the cluster repo and let ArgoCD sync.
- `rustfs-public-service.yaml` — the dev-tools Service + EndpointSlice
  shim. Apply to dev-tools.
- `ingressroute-rustfs.yaml` — a Traefik IngressRoute alternative to
  the K8s Ingress rule. The cloudflare-tunnel-ingress-controller
  does NOT watch IngressRoute objects, so this only works if
  the K8s Ingress already lists `artifacts.booppr.com`. Kept here
  for completeness (e.g. for clusters that route only via Traefik).

## Operator checklist

1. `kubectl apply -f rustfs-public-service.yaml -n dev-tools` (shim)
2. Patch the boop K8s Ingress in the cluster repo: add the
   `artifacts.booppr.com` rule from `k8s-ingress-addition.yaml`.
   After ArgoCD reconciles, the cloudflare-tunnel-ingress-controller
   picks up the new host and adds the DNS CNAME.
3. Patch the dev-tools `rustfs-config` ConfigMap to add
   `BOOP_RUSTFS_PUBLIC_ENDPOINT: "https://artifacts.booppr.com"`.
4. Roll the receiver Deployment so it picks up the new env var
   (ArgoCD will sync the digest-pin update).

After step 4, the receiver mints presigned URLs against
`https://artifacts.booppr.com/...`. The cloudflare-tunnel forwards
to the rustfs Service, rustfs validates the S3 V4 signature
against the request's `Host` header, and the bytes stream to the
browser.
