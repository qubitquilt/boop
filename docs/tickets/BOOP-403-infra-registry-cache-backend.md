# BOOP-403: infra — in-cluster registry as the BuildKit cache backend

## Status

Implemented (PR #393, `e54e5d8`; the registry StatefulSet half in
`homelab-infra`). Measured 2026-10-12 evening (BOOP-418):

- **The registry is live**: `buildcache` Deployment + 40Gi PVC in
  `buildx-builder` ✓.
- **GHA cache usage, day 0 of the 3-day window: 10.01 GiB / 261
  entries** (was 8.32 GiB / 346 entries pre-change). The digest-bot
  builds between the 402 merge (20:35Z) and the 403 merge (21:14Z)
  still ran the old GHA cache config and pushed usage over the cap;
  the entry count is draining. The "< 1 GiB within 3 days" verdict
  lands **2026-10-15**.
- **Cold build via the registry `cache-from` alone** — unmeasured;
  needs a deliberate cold-build observation.


**Lands in:** `homelab-infra` (plus the five build workflows in this
repo).

## Goal

Move the bulk of the BuildKit cache off GitHub's Actions cache, which
has already crossed its cap, onto a registry the cluster owns.

## Background

The repository Actions cache is saturated and growing faster than
the existing prune job can reclaim it. From the `prune-action-cache`
job's own nightly log, which prints the usage it observed:

```
date        usage              freed by the job
2026-10-08  7.75 GiB / 306     0.81 GiB
2026-10-09  5.77 GiB / 329     (log truncated)
2026-10-10  9.85 GiB / 395     2.77 GiB
2026-10-11  10.34 GiB / 318     2.75 GiB   <-- over the 10 GB cap
2026-10-12  7.58 GiB / 313     0.00 GiB
2026-10-12  8.32 GiB / 346     (measured directly)
```

Growth between 10-09 and 10-11 is roughly **2.3 GiB per day**. The
prune frees up to 2.75 GiB a night and on 10-12 freed nothing. It
is losing the race, and on 2026-10-11 the cache went over GitHub's
10 GB repository limit, at which point GitHub evicts
least-recently-used caches.

The impact is not a failed build. It is that the layers the current
build wants are the ones evicted, so the hit rate collapses at
exactly the wrong moment.

Composition, measured:

```
346 entries, 8.32 GiB
  buildkit-*    308 entries    7.9 GiB
  ms-playwright   1            281 MiB
  pnpm            1            151 MiB
  bun             1             34 MiB
  setup-node      3            147 MiB
```

Roughly 2.5 to 3 GB is unique content. The rest is chain-ID
re-keying. Re-running the prune job's own clustering logic against
live data finds the duplicates it was written to catch:

```
cluster of 3: 142.6 MiB, 142.6 MiB, 142.6 MiB
cluster of 4: 235.8 MiB, 235.8 MiB, 236.1 MiB, 236.4 MiB
cluster of 2: 845.2 MiB, 845.2 MiB
```

Those clusters are the `ubuntu:24.04` base and the ~845 MB
`toolchains` layer re-exported under new chain IDs, caused by
`apt-get update` in a non-reproducible stage.

### Why a registry, and why not just prune harder

Three reasons, in order of weight.

**Volume.** A registry on a PVC is bounded by the cluster's disk,
not by a 10 GB plan limit. The cluster has roughly 130 GiB across
six nodes; even a conservative 40 GiB cache budget is four times
the current ceiling.

**Speed.** The GHA cache backend is a network service reached over
the internet. A registry on `ClusterIP` is a pod-to-pod hop on the
LAN. The `e2e` job already shows the shape of this cost: 38s to
restore 432 MiB from the GHA backend. Moving 8 GB through the same
API on every cold build is the dominant term in the current cache
behaviour.

**Correctness.** `type=registry` keeps intermediate layers addressable
by digest rather than by chain ID, which is what collapses the
duplication the prune job is working around.

Spegel cannot serve this. Spegel intercepts pulls at the
**containerd** layer; `buildkitd` runs its own HTTPS resolver and
never touches containerd. Its 6 healthy nodes are invisible to a
build, which is why this ticket needs an actual registry rather
than a configuration change to what is already running.

## Scope

1. Deploy a registry in the cluster: `registry:2` (or `zot`) with a
   PVC, a `ClusterIP` Service, and a NetworkPolicy consistent with
   the other dev-tools policies. Keep it inside the cluster. It
   holds build cache, which is disposable, so it needs no public
   ingress and no external secrets.
2. Enable `buildkitd` registry mirrors in its config so `FROM`
   pulls resolve through it. This is what BOOP-404 consumes.
3. Point the five build workflows at it:

   ```yaml
   cache-from: type=registry,ref=boop-buildcache/<image>:main
   cache-to: ${{ github.event_name == 'push' && format('type=registry,ref=boop-buildcache/<image>:main,mode=max') || '' }}
   ```

   Keep the export-only-on-push policy. That part of QUB-114 is
   correct and is not what went wrong.
4. Keep a `type=gha` `cache-from` alongside the registry as a
   fallback for a cold PVC. **Do not** keep `cache-to type=gha` for
   the buildkit blobs; that is the 7.9 GiB to remove. The pnpm,
   bun, setup-node and Playwright caches stay on GHA; they total
   about 613 MiB and are not the problem.

## Non-goals

- **No publishing application images to this registry.** It is a
  build cache. `ghcr.io` stays the destination for everything that
  gets deployed; this is not a move off GHCR.
- **No garbage collection work.** `registry:2` with
  `delete: enabled` and a retention policy is the whole feature.
  Do not hand-roll retention.
- **No cross-cluster replication.** Single cluster, single PVC.
- **No change to the `prune-action-cache` job.** BOOP-405 retires
  it once this lands. Deleting it in the same change leaves no
  safety net if the registry misbehaves.

## Acceptance

- A full cold build completes with the GHA `cache-from` removed
  and the registry `cache-from` alone, proving the registry holds a
  complete layer graph.
- Repository Actions cache usage falls below **1 GiB** within
  three days and stays there, with no buildkit blobs remaining in
  the GHA cache.
- `kubectl exec -n <registry> -- registry garbage-collect` reports
  blobs reclaimed, proving retention is working.
- The five build workflows still produce byte-identical images for
  the same commit, so this changes cache locality and nothing else.
- CI wall-clock for a cold `build-runner` is under 120s, against
  the 290s `Build and Push` baseline.

## Risk

Medium, and it introduces a new dependency on local disk.

**Disk.** A BuildKit registry grows without bound until retention
reclaims it. This is the risk to watch. Size the PVC
deliberately, set a retention window that matches how often the
base images actually move, and alert at 85%. A full PVC fails
builds with an error that reads like a corrupt layer rather than a
full disk, so the alert is the only early warning.

**A cache that is wrong rather than absent.** A stale registry
serving an old layer would be far worse than no cache. BuildKit's
content-addressed verification makes this structurally unlikely, and
the byte-identical-images acceptance criterion is the check that
would catch it.

**Single point of failure.** One registry pod serving six image
builds is a shared dependency that did not exist before. Run it
with a replica of 2 if the storage class allows, or accept the
single replica and make the fallback explicit: a registry outage
must degrade to a cold build, not to a failed one.

**Not a GHCR mirror.** Do not add this registry as a pull-through
of Docker Hub. BOOP-339 already solved the quota problem with
`mirror.gcr.io`, and reintroducing a Hub proxy would undo that.

## Related

- BOOP-402 — the persistent builder this cache front-ends.
- BOOP-404 — base-image mirrors through the same registry.
- BOOP-405 — retiring `prune-action-cache` once this lands.
- `prune-action-cache.yaml` — the band-aid this makes unnecessary,
  kept until it does.
- `docs/tickets/CI-AUDIT-2026-10-12.md` — the usage timeline.