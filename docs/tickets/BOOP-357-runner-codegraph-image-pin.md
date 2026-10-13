# BOOP-357: runners — pin + bake the CodeGraph binary

## Goal

Get a verified CodeGraph binary into the runner image so every
later ticket can assume `codegraph` is on PATH. No review behavior
changes land here.

## Background

CodeGraph (`colbymchenry/codegraph`, MIT) pre-indexes a repo into
a SQLite graph of symbols, call edges, and dependencies, then
answers structure questions in one call. Latest release at ticket
time is v1.6.2, which ships `codegraph-linux-arm64.tar.gz` (63 MB)
plus an amd64 sibling.

Boop runs a deliberately restricted pod. Three of the adoption
constraints land on this ticket:

- **Arch.** The runner image is arm64-only (`.github/workflows/`
  pins `platforms: linux/arm64`, and every toolchain case in the
  Dockerfile fails loudly on amd64). CodeGraph publishes both
  arches, so this matches — but the pin set follows the rtk
  pattern, not the toolchain pattern: rtk fills both arms and the
  case statement selects, so adding amd64 to CodeGraph later is
  one ARG.
- **Supply chain.** BOOP-203's rule is that every downloaded
  binary is pinned by sha256 and the build verifies it. A 63 MB
  third-party binary gets the same treatment. The release also
  ships SLSA v1.0 L2 build attestations, so the pin is
  independently checkable.
- **Telemetry.** CodeGraph collects anonymous usage stats
  (tool/command/language aggregates — never code, paths, symbol
  names, or queries) and is **on by default**. The runner's egress
  policy is `0.0.0.0/0:443` minus link-local
  (`apps/k8s/base/network-policy.yaml`), so an on-by-default
  phone-home is reachable from a pod reading customer source.
  It must be off in the image, not left to a runtime env var.

## Scope

1. New `codegraph` build stage in `apps/runner/Dockerfile`,
   modeled on the `rtk` stage: per-arch asset + sha256 ARG, a
   `case "${TARGETARCH:-arm64}"` selector that exits 1 on an
   unknown arch, `sha256sum -c` verification, extract, `chmod
   0755`, and a `--version` smoke so a broken download fails the
   build rather than the first review.
2. Bake `CODEGRAPH_TELEMETRY=0` (and `DO_NOT_TRACK=1` as a second
   layer) into the runtime stage `ENV` block at `Dockerfile:431`,
   alongside the existing `RTK_TELEMETRY_DISABLED=1`.
3. Copy the bundle to `/opt/codegraph` and symlink it onto PATH
   — **not** `COPY --from=codegraph /out/codegraph
   /usr/local/bin/codegraph`. See the layout note below; the naive
   copy is broken.
4. Size the WAL valve: `ENV CODEGRAPH_WAL_VALVE_MB=64` and
   `CODEGRAPH_WAL_HEAL_MB=64`. CodeGraph's default soft threshold
   during indexing scales to the larger of 256 MB and a quarter of
   the index size, capped at 2 GB. That default is unbounded from
   our side, and a Solo tenant's PVC is 1 GiB
   (`storageQuotaGi`, `onboarding.go:72`) — already shared with the
   working tree, the LFS cache, and `.boop-cache/`. Pinning the
   valve makes the transient write amplification a known constant
   instead of a function of repo size. Revisit the value once
   BOOP-358 reports real index sizes on a tenant PVC.
5. Record the pins in the Dockerfile header comment the way
   BOOP-203 documents its toolchain pins, including where the
   sha256 came from.

### Layout: the asset is a bundle, not a binary

The release asset does not unpack to a single executable. Each
one is a bundle of three siblings:

```
codegraph-linux-arm64/
├── bin/codegraph     # 40-line /bin/sh launcher
├── node              # full Node v24 runtime, 121 MB
└── lib/              # 168 MB (parsers, Rust kernel, deps)
```

The launcher resolves its own directory and execs
`$DIR/node $DIR/lib/dist/bin/codegraph.js`. So all three must
land at a fixed prefix, and the runner stage copies `/out` to
`/opt/codegraph` whole, then symlinks
`/opt/codegraph/bin/codegraph` → `/usr/local/bin/codegraph`.
The launcher resolves symlinks before computing its directory, so
the link works. Copying only `bin/codegraph` to
`/usr/local/bin` would leave it looking for `/usr/local/node`
and failing on the first call.

Two consequences worth keeping:

- **Keep the bundled Node v24.** The runtime image's own Node 22
  cannot substitute: the bundle reaches for `node:sqlite`, which
  is unflagged on 24 and still behind `--experimental-sqlite` on
  22.
- **Ship the bundle intact.** `.map`/`.d.ts` are ~9 MB and the
  viewer ~2.5 MB — a small win against 284 MB, and the risk of
  dropping something the CLI lazily requires is not worth it.
  Trimming is a follow-up if image size ever becomes a problem.

## Non-goals

- Indexing anything. This ticket only produces a binary on PATH.
- The MCP server. Do **not** wire it: it is stdio + a background
  daemon + a local socket + a per-project writer lock, all of
  which are liability in a single-shot Job. Later tickets use the
  CLI, which emits the same payload.
- Any `.codegraph` directory on a PVC.

## Acceptance

- `make docker-build IMAGE=…:dev` succeeds on arm64 and the image
  reports `codegraph --version` at the pinned release.
- A tampered tarball fails the build at `sha256sum -c`.
- `docker run --rm <image> sh -c 'codegraph --version; echo
  $CODEGRAPH_TELEMETRY'` prints the version and `0`.
- Image size delta recorded in the PR body.

## Status: shipped

Merged to main via PR #367 (`9760cd5`) — the wave is landed.

Verified on `linux/arm64`:

| Check | Result |
|---|---|
| `codegraph` stage builds, pin verified in-build | `sha256sum -c` OK, `--version` → `1.6.2` |
| Tampered sha256 fails the build | `sha256sum: FAILED` → build error, exit 1 |
| `/out` layout after unpack | `bin/`, `lib/`, `node` — **284 MB** |
| Runtime symlink + ENV, as user `ubuntu` | `/usr/local/bin/codegraph` → `1.6.2`; `CODEGRAPH_TELEMETRY=0 DO_NOT_TRACK=1 VALVE=64 HEAL=64` |
| Telemetry default (confirming it needs killing) | `codegraph telemetry` → `enabled (default)` |

**Image size delta: +284 MB**, not the ~180 MB this ticket
originally guessed. The bundle is 63 MB compressed (121 MB of
that is a bundled Node v24, 168 MB is `lib/`). Recorded here so
nobody re-derives it.

## Related

- BOOP-203 (toolchain image) — the sha256-pin convention this
  follows.
- BOOP-358 (index the base at onboarding) — the first consumer.
