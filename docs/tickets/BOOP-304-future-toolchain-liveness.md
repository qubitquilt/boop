# BOOP-304: future — build-time URL liveness check for toolchain pins

## Goal

The BOOP-203 toolchain stage pins tarball URLs + sha256
hashes. The current contract catches tampering (a hash
mismatch fails the `sha256sum -c` step) but not stale
pins — when an upstream (Astral, Go, Temurin, Ruby) rotates
its asset name, the URL 404s silently inside `curl -fsSL`
because the file does not exist. The first BOOP-203 build
hit this: Astral's python-build-standalone release tag
rotated between pinning and live, and the Python stage
broke in CI for ~30 minutes before being recovered with
a `3.12.14+20260825` bump.

Add a build-time URL liveness probe so a future rotation
fails the workflow loudly, not in the runner image.

## Status

Out of scope for the current stack. Tracks the PR-221
review follow-up.

## Sketch

- 304a: add `probe-toolchain-urls.sh` to
  `apps/runner/scripts/`. For every `ARG *_SHA256_ARM64`
  + `ARG *_URL_ARM64` pair in the Dockerfile, the script
  HEAD-requests the URL (no download) and verifies:
  - 200 OK,
  - the resolved `Content-Length` is non-zero,
  - the body's sha256 (downloaded as a stream) matches the
    pinned hash.
  The probe runs against the public Astral / Go /
  Temurin / Ruby release listings (not just the direct
  tarball URL) so a rotation in the listing is caught
  even when the underlying URL still resolves.
- 304b: wire the probe into
  `.github/workflows/build-runner.yaml` as a
  pre-build step. A probe failure fails the build with a
  clear message naming which toolchain + which URL +
  which hash.
- 304c: the Dockerfile adds a comment near every
  toolchain `ARG` block: `# BOOP-304: the URL + sha256
  here is probed at build time. Do not rotate the upstream
  without updating both the pin and the release index
  pointer.`

## Depends on

- BOOP-203 (the toolchain stage exists; this ticket adds
  the probe, not the toolchains themselves).

## Risk

Public release listings can be rate-limited or behind
authentication. The probe must not add an outage dependency
to the build. Fall back to "skip probe, log warning, do
not fail" if the listing endpoint is unreachable, but
fail if the direct tarball URL is unreachable (that one is
in the build's critical path).

## Note

This is a workaround for the trust gap between "the
hash matches" and "the hash is of something we actually
fetched." Long-term, the right fix is a signed manifest
of toolchain versions (Cosign-signed JSON listing every
supported version + URL + sha256, generated and signed by
the operator). BOOP-301's image-signing work is the
starting point; BOOP-304 is the explicit URL-liveness
slice that buys us time before the manifest lands.