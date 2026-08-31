# BOOP-301: future — image signing + SBOM + provenance + CVE scan

## Goal

The receiver and runner images ship with Cosign signatures, an
SBOM, SLSA provenance attestations, and a CVE scan that fails
the build on Critical/High findings in the runtime base image.
ArgoCD verifies the signatures at sync time.

## Status

Out of scope for the current stack. Tracks the security report
items that don't gate on multi-tenant conversion.

## Sketch

- 301a: add `cosign sign` to
  `.github/workflows/build-receiver.yaml` and
  `.github/workflows/build-runner.yaml`. Push signature to
  `ghcr.io/qubitquilt/boop-{receiver,runner}.sig`.
- 301b: generate SBOMs with `anchore/sbom-action` (or
  `syft`). Push to
  `ghcr.io/qubitquilt/boop-{receiver,runner}.sbom`.
- 301c: emit SLSA provenance attestations using
  `slsa-framework/slsa-github-generator`. Push to
  `ghcr.io/qubitquilt/boop-{receiver,runner}.intoto.jsonl`.
- 301d: enable Kyverno (or ArgoCD `policyController`) to
  require Cosign signature verification on the `dev-tools`
  namespace.
- 301e: add `grype` (or `trivy`) scan to the build pipeline;
  fail the build on Critical/High CVEs in the runtime base
  image. Use the SBOM from 301b as the scan target so the
  CVE list is reproducible.
- 301f: track CVE suppression via a `vulnerabilities.allow`
  YAML file in the repo with a 90-day expiry per entry; the
  build script fails if any entry is past expiry.

## Depends on

Nothing in the stack. Independent track. The `BOOP-203` Note
calls out that the toolchain stage adds attack surface — this
ticket is where that surface gets covered.

## Risk

Cosign + Kyverno is a meaningful cluster-level change. Plan a
rollout window with the cluster operator; have a fallback
path that allows unsigned images for one minor release while
clusters adopt the policy.