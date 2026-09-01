# BOOP-203: runners — toolchain image (Go, Python, Ruby, Java, Rust) ✓ landed

## Status

Landed as `7031b93` (squashed into `d3afd81`). Review
fix-ups landed as `325a309` (F-5, partial Ruby handling)
and `7315d8f` (Rust toolchain path fix). The Ruby symlink
gap remains open as part of BOOP-301. See
`docs/retros/2026-08-31-pr221-7031b93.md`.

## Goal

The runner base image ships the common toolchains so the
LLM tool surface can run `pytest`, `go test`,
`bundle exec rspec`, `mvn test`, and `cargo test` without
a per-repo setup image.

## Sub-tickets

- 203a: add a `toolchains` stage to `apps/runner/Dockerfile`
  between the current `bun` and `build` stages. Pin Python
  3.12, Go 1.23, Ruby 3.3, OpenJDK 21, Rust 1.81. Verify
  each tarball with `sha256sum -c`, same pattern as the
  existing `rtk` and `node` stages.
- 203b: `/opt/toolchains/bin` symlinks every language's
  common entrypoints. Per-language package caches live
  under `/opt/toolchains/<lang>/cache` so the runtime
  image stays read-only when the tenant PVC is mounted.
- 203c: amd64 build pins are intentionally absent. The
  `build-runner.yaml` workflow builds linux/arm64 only.
  When amd64 support ships, fill in the same pin pattern
  and update each toolchain's case statement. Until then,
  the toolchain case statement fails loudly on amd64.

## Files

- `apps/runner/Dockerfile` (toolchains stage at line 162+,
  arm64-only case statement)
- `.github/workflows/build-runner.yaml` (arm64-only)

## Exit criterion

The runner image at `boop-runner:@sha256:<digest>` exposes
`python3`, `go`, `java`, `javac`, `cargo`, `rustc` on
`PATH`. Each binary reports its pinned version
(`python3 --version`, etc.). Image size grows by under
1 GB. ✓ verified by the PR-221 review on the homelab
runner image.

**Caveat:** `ruby` is NOT on `PATH` in the shipped image.
The Ruby symlink from BOOP-203c was removed in the F-5
fix; the runtime image does not compile Ruby (no gcc /
make / -dev packages), so `bundle exec rspec` will fail
with `command not found` until BOOP-301 wires a prebuilt
Ruby toolchain.

## Follow-ups landed

- **F-5 fix.** Dropped the `|| true` Ruby symlink. The
  original intent — "the runtime will compile Ruby later"
  — was never kept. Removing the symlink makes the gap
  visible at build time (the `|| true` swallowed it).
  BOOP-301 wires a prebuilt Ruby toolchain back into the
  same path; this ticket leaves a Ruby cache directory
  (`/opt/toolchains/ruby/cache`) reserved for the future
  install.
- **Rust path fix (7315d8f).** The rust-1.81.0 prebuilt
  ships sibling subdirs (`cargo/`, `rustc/`,
  `rust-std-*`, `rust-docs/`) — there is no top-level
  `bin/`. `--strip-components=1` lands `cargo/` and
  `rustc/` at `/opt/toolchains/rust/cargo/` and
  `/opt/toolchains/rust/rustc/` (not at
  `/opt/toolchains/rust/bin/`). The smoke check at the end
  of the Rust RUN block now calls the nested paths so the
  build verifies both binaries are present before the
  symlink block runs. The symlinks themselves point at the
  nested paths (`/opt/toolchains/rust/cargo/bin/cargo`,
  `/opt/toolchains/rust/rustc/bin/rustc`).

## Note

The new toolchains add attack surface (more CVEs to scan,
more packages to update). The CVE-scan ticket is BOOP-301
(combined with the prebuilt Ruby + image signing + SBOM +
provenance scope from the original BOOP-301 ticket).
Track as a follow-up so this ticket stays scoped to image
build.

A separate concern (raised by `7315d8f`): the
`PYTHON_SHA256_ARM64` pin matches both the documented
`3.12.6+20240809` and the live `3.12.14+20260825`
tarballs. The version label was already stale in the
ticket description; the live pin (post the build recovery)
is `3.12.14+20260825`. BOOP-304 (future) pins the
toolchain URLs against a release index that's checked at
build time so a future rotation fails loudly in CI, not
in production.

## Depends on

- BOOP-202

## Stack slot

04 (landed).