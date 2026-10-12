# BOOP-385: runners — writable per-language toolchain caches

## Goal

Make `run_command`'s promise real. BOOP-203 put Go, Python, Java and Rust on
the review pod's PATH so the LLM can run the PR's test suite; this ticket makes
the first `go test` / `cargo test` actually complete, by moving every
per-language cache home off the read-only rootfs onto the tenant PVC.

No new feature here. This is flag-independent repair: the review path's
existing tool surface hits the same wall today, and the auto-fix wave
(BOOP-389) is the first heavy consumer.

## Background

The container runs `ReadOnlyRootFilesystem: true`
(`containerSecurityContext`, `apps/receiver/internal/webhook/jobbuilder.go`),
and the tenant PVC mounts only at `/work`. The Dockerfile pins the caches
inside the toolchain trees:

```
GOPATH=/opt/toolchains/go/cache
GOCACHE=/opt/toolchains/go/cache/build
CARGO_HOME=/opt/toolchains/rust/cache
```

All three are on the container's read-only filesystem at runtime. The first
`go test ./...` dies initializing its build cache; `cargo test` dies on the
crate cache; pip and npm default their caches under `$HOME/.cache`
(`HOME=/home/runner`, also read-only at runtime). BOOP-203's acceptance
checked `--version` smoke lines, which write nothing — the gap was never
exercised.

The tenant PVC already has a cache root: `/work/.boop-cache/` (the CodeGraph
index lives there). The toolchain caches join it.

## Design

### Env (Dockerfile, runtime stage)

```
GOCACHE=/work/.boop-cache/go/build
GOPATH=/work/.boop-cache/go/path
CARGO_HOME=/work/.boop-cache/cargo
PIP_CACHE_HOME=/work/.boop-cache/pip
npm_config_cache=/work/.boop-cache/npm
```

The legacy single-tenant path (no PVC) mounts a writable EmptyDir at `/work`,
so the same values work there — the caches are simply per-Job.

### Prep + prune helper (`apps/runner/src/lib/cache-prep.ts`)

`prepareToolchainCaches(deps)`: `mkdir -p` each cache dir (a missing dir fails
some tools — cargo in particular), then prune each language's cache to its
cap: walk the directory, oldest-first eviction until under
`BOOP_CACHE_CAP_MB`. The default is tuned so working tree + LFS cache +
CodeGraph index + all caches fit a 1 GiB Solo PVC (`storageQuotaGi`,
`onboarding.go`). Plain fs work, no exec; unit-tested with a fake fs.

BOOP-389's fixer stage calls it before the agent runs; an expert may call it
before the first `run_command` of a given language. Cheap either way — a stat
walk, not a scan.

### What stays broken (documented, not fixed)

- **No compiler in the image.** `node-gyp`, Python C-extensions, anything
  needing `gcc`/`make` fails with a clear error. Fixing it is an image-weight
  decision, not this ticket.
- **No Ruby binary** (BOOP-301).
- **Wrapper downloads are network.** Maven/Gradle wrappers fetch from the
  network on first use; `run_command`'s network denylist blocks them.
  Documented; not solved here.

## Non-goals

- No image-size work. The cache move is env-only; the toolchain stages stay
  as they are.
- No per-repo tool provisioning. Network installs are denied by the existing
  denylist; the fixer runs what the repo's own lockfile-driven flow can run
  offline.
- No changes to the k8s Job spec — the PVC mount already covers `/work`.

## Acceptance

- `docker build` passes; the runtime entry-point `--version` checks still
  pass (they write nothing).
- A local-run review of a Go PR: an expert's `run_command` `go test ./...`
  exits 0, and a second Job against the same repo reuses the build cache
  (second compile measurably faster; the cache dir populated on the PVC).
- The prune helper's unit test: an over-cap cache dir evicts oldest-first and
  lands under the cap; a fresh cache is created, not skipped.
- A no-PVC review still passes (caches land in the EmptyDir).
- Nothing under `/opt/toolchains` is written at runtime.

## Effort

~120 lines including tests plus a Dockerfile ENV block. Small, but the prune
cap is the part worth getting right — an uncached toolchain is a slow review;
an over-full PVC is a dead one.

## Related

- BOOP-203 — the toolchains stage this repairs
- BOOP-389 — the fixer loop, the first heavy consumer
- BOOP-301 — the Ruby/compiler gaps that stay open
- CodeGraph wave (357) — co-tenant of `.boop-cache/`; its index counts
  against the same cap
