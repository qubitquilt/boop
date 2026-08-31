# BOOP-203: runners — toolchain image (Go, Python, Ruby, Java, Rust)

## Goal

The runner base image ships the common toolchains so the LLM
tool surface can run `pytest`, `go test`, `bundle exec rspec`,
`mvn test`, and `cargo test` without a per-repo setup image.

## Sub-tickets

- 203a: add a `toolchains` stage to `apps/runner/Dockerfile`
  between the current `node` and `build` stages. Pin Python
  3.12, Go 1.23, Ruby 3.3, OpenJDK 21, Rust 1.81. Verify each
  tarball with `sha256sum -c`, same pattern as the existing
  `rtk` and `node` stages.
- 203b: add `/opt/toolchains/bin` to `PATH` in the runtime
  stage. Place per-language package caches under
  `/opt/toolchains/<lang>/cache` so the runner image stays
  read-only when the tenant PVC is mounted.
- 203c: update the build context in
  `.github/workflows/build-runner.yaml` to include the new
  stage's tarballs. Verify the build matrix hashes in the
  generated `bom.json` match the Dockerfile.

## Files

- `apps/runner/Dockerfile`
- `.github/workflows/build-runner.yaml`

## Exit criterion

The runner image at `boop-runner:@sha256:<digest>` exposes
`python3`, `go`, `ruby`, `java`, and `cargo` on `PATH`. Each
binary reports its pinned version (`python3 --version`, etc.).
Image size grows by under 1 GB.

## Depends on

- BOOP-202

## Stack slot

04.

## Note

The new toolchains add attack surface (more CVEs to scan, more
packages to update). The CVE-scan ticket is BOOP-301; track it
as a follow-up so this ticket stays scoped to image build.