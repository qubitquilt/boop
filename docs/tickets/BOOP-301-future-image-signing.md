# BOOP-301: future — prebuilt Ruby + image signing + SBOM + provenance + CVE scan

## Goal

Two follow-ups from the BOOP-203 review, plus the
original signing/SBOM/CVE scope. Track together because the
runner image change is the same edit cycle:

1. **Prebuilt Ruby toolchain.** BOOP-203 dropped the Ruby
   symlink (F-5) — `ruby` is not on `PATH` because the
   runtime image never compiles Ruby. Add a prebuilt Ruby
   tarball (from `ruby-build` or a maintained mirror) and
   re-symlink `/opt/toolchains/bin/ruby`. Verify with the
   same `sha256sum -c` pattern as the existing toolchains.
2. **Cosign-signed runner image.** Add `cosign sign` to
   `.github/workflows/build-runner.yaml` + push signature
   to `ghcr.io/qubitquilt/boop-runner.sig`. Enable Kyverno
   or ArgoCD `policyController` to require signature
   verification on the `dev-tools` namespace.
3. **SBOM.** Generate with `anchore/sbom-action` (or
   `syft`). Push to `ghcr.io/qubitquilt/boop-runner.sbom`.
4. **SLSA provenance.** Emit with
   `slsa-framework/slsa-github-generator`. Push to
   `ghcr.io/qubitquilt/boop-runner.intoto.jsonl`.
5. **CVE scan.** Add `grype` (or `trivy`) to the build
   pipeline. Fail on Critical/High CVEs in the runtime
   base image (the SBOM from step 3 is the scan target so
   the CVE list is reproducible).

This ticket tracks all five as one image-build rotation
so the runner Dockerfile + the workflow + the kustomize
overlays move together.

## Status

Out of scope for the current stack. Tracks the PR-221
review follow-up (F-5, plus the original security report
items).

## Sketch

- 301a: add a `ruby-build` prebuilt tarball to the
  Dockerfile's toolchain stage. Pin Ruby 3.3.5 (matches
  the existing `RUBY_VERSION`); fetch a maintained
  prebuilt from `github.com/rbenv/ruby-build/releases` (or
  the `ruby/ruby` source tree if no prebuilt ships). Re-add
  the `ln -sf /opt/toolchains/ruby/bin/ruby
  /opt/toolchains/bin/ruby` symlink (BOOP-203's F-5 fix
  dropped it). Verify `bundle exec rspec --version` on
  a sample repo.
- 301b-f: image signing / SBOM / provenance / CVE scan as
  described in the Goal section above.

## Depends on

- BOOP-203 (the toolchain stage exists).
- BOOP-304 (the URL liveness probe is a useful precondition
  for the SBOM-and-sign work — a rotation that breaks the
  build mid-sign would land a half-attested image).

## Risk

Cosign + Kyverno is a meaningful cluster-level change. Plan
a rollout window with the cluster operator; have a
fallback path that allows unsigned images for one minor
release while clusters adopt the policy.

The `grype` CVE gate on the runtime base image may surface
CVEs in the underlying `ubuntu:24.04` base image that are
out of our control. A suppression file with a 90-day
expiry per entry keeps the gate actionable without
swallowing real CVEs.

## Note

The Ruby prebuilt is the load-bearing change — without it,
BOOP-203's `bundle exec rspec` exit-on-review bug remains
in the field. The signing/SBOM/provenance/CVE work can
land in a separate rotation if the Ruby piece is
contested.