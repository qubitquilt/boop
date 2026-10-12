# BOOP-391: ci — route BuildKit base-image pulls through the registry

**Lands in:** `homelab-infra` for the BuildKit config, this repo for
the Dockerfile confirmation.

## Goal

Stop `buildkitd` re-downloading base images from the internet when
the identical bytes are already on disk on every node.

## Background

Spegel is healthy on all six nodes. It is also invisible to every
build.

```
$ kubectl get pods -n spegel -o wide
spegel-2nmg6   Running  91d  qubit-quilt-node-5
spegel-gqjb4   Running  91d  qubit-quilt-node-2
spegel-vh7cn   Running  84d  qubit-quilt-node-6
spegel-wnc5n   Running  91d  qubit-quilt-node-3
spegel-wrhcg   Running  91d  qubit-quilt-node-1
spegel-xrkcl   Running  91d  qubit-quilt-node-4
```

Its logs show it working: live `OCI event` entries for
`docker.io/curlimages/curl@...`, alongside the benign `BLOB_UNKNOWN`
race errors it recovers from by racing peers and falling back
upstream.

The reason it cannot help is structural. **Spegel intercepts pulls
at the containerd layer.** `buildkitd` runs its own HTTPS resolver
and never talks to containerd, so every base-image pull in a build
goes out to the internet:

```
mirror.gcr.io/library/ubuntu:24.04          x6 stages in apps/runner
mirror.gcr.io/library/node:22-bookworm-slim
mirror.gcr.io/library/golang:1.26-alpine
mirror.gcr.io/library/debian:bookworm-slim
gcr.io/distroless/nodejs22-debian12:nonroot
gcr.io/distroless/base-debian12:nonroot
```

`build-runner` pays the most. Its `Build and Push` step is **290s**
against a 97s `build-web-admin`, because it pulls nine immutable,
sha256-pinned artifacts whenever the cache misses:

```
node, bun, python, go, ruby, jdk, rust, rtk, codegraph
```

Plus the `# syntax=mirror.gcr.io/docker/dockerfile:1.7` frontend,
which BuildKit fetches before it reads any line of the Dockerfile.

## Scope

1. Configure the BuildKit daemon from BOOP-389 with a
   `buildkitd.toml` declaring mirrors for `docker.io`,
   `mirror.gcr.io` and `gcr.io` that point at the in-cluster
   registry from BOOP-390.
2. Seed the registry with the base images the six Dockerfiles
   reference. A mirror config on an empty registry gives a build
   that is slower than before, because it now pays a local hop
   before falling through to upstream.
3. Keep `mirror.gcr.io` as the *source* behind the mirror, not
   Docker Hub. BOOP-339 already established that Google's
   pull-through cache is the right upstream for the official
   images, and routing through Docker Hub would reintroduce the
   anonymous quota the ticket was written to close.

### On why not to point BuildKit at Spegel directly

There is no supported way to do it. Spegel registers itself with
containerd, and BuildKit has no containerd-backed pull path. Making
this work would mean running BuildKit with a custom resolver that
Spegel also implements, which is a maintenance burden larger than
the win. The registry from BOOP-390 is the supported route and is
also a better cache, because it stores buildkit layer metadata
rather than only image manifests.

## Non-goals

- **No change to the `FROM` lines.** They stay on
  `mirror.gcr.io` and `gcr.io`, exactly as BOOP-339 and BOOP-385
  left them. The mirror config is transparent to the Dockerfile, so
  the source stays readable and the BOOP-339 comment stays true.
- **No change to `ghcr.io`.** Application images are unaffected.
- **No Spegel configuration change.** It is healthy and doing its
  job for every non-build pull. Leave it alone.
- **No removal of the `sha256sum -c` checks.** Route the download
  from a different host; do not weaken the verification.

## Acceptance

- A cold `build-runner` with an **empty** BuildKit content store
  completes `Build and Push` in under 120s, against the 290s
  baseline. That number is the whole point: with a warm store the
  base pulls are already cache hits, so this measures the pull path
  specifically.
- `buildkitd` logs show the base images resolving through the
  in-cluster registry rather than reaching `registry-1.docker.io`
  or `mirror.gcr.io` directly.
- Every image still builds byte-identically, verified by digest.
- The `sha256sum -c` verification in every toolchain stage still
  fails the build on a deliberately corrupted hash, proving the
  mirror did not bypass verification.

## Risk

Low to medium, and the failure mode is a slow build rather than a
wrong one.

**A partially seeded registry is worse than an unseeded one.**
BuildKit will try the mirror, miss, and fall through to upstream,
paying the local hop on every pull. Seed all six base images and
all six distroless variants before switching the config on, and
verify the registry has them with a digest compare rather than
assuming the seed worked.

**Staleness.** A mirror serving an older base than upstream turns a
security-patch question into a silent one. The build is not broken;
it is just building on an old base. Pick a short retention window
and re-seed on a schedule, or make the registry a pull-through so
it tracks upstream by construction. The pull-through route is
simpler and costs one upstream hop per unique tag, which is
negligible.

## Related

- BOOP-339 — established `mirror.gcr.io` as the upstream. This
  ticket keeps that choice and routes around it, not back to
  Docker Hub.
- BOOP-389 — supplies the daemon this configures.
- BOOP-390 — supplies the registry and its seeding.
- BOOP-385 — removes the last bare Docker Hub reference, which
  matters more once every pull is routed.