# BOOP-402: infra — persistent, bounded BuildKit builder

## Status

Implemented (PR #392, `37efb5f`; the buildkitd StatefulSet half in
`homelab-infra` on `ci/boop-389-390-build-cache`). Measured 2026-10-12
evening, first build through the new backend (BOOP-418):

- **`docker/setup-buildx-action` step: 1.0s** (baseline 33–34s;
  target < 3s ✓). The persistent daemon removed the step's entire
  cost, as predicted.
- **`build-runner` Build and Push: 192s** (baseline 290s; target
  < 120s — not yet met on this one sample; the first build through a
  fresh backend pays cold-cache costs).
- **The builder pod is bounded**: requests 2 CPU / 4Gi, limits 8Gi
  (live `kubectl get sts buildkit -n buildx-builder`) ✓.
- **StatefulSet + 20Gi PVC live** in `buildx-builder` (local-path,
  per the recorded deviation).
- **"100% local cache hit"** — unmeasured; needs a warm build's
  buildx output inspected on the next deliberate run.


**Lands in:** `homelab-infra`.

## Goal

Replace the per-job ephemeral BuildKit pod with one long-lived,
resource-bounded daemon whose content store survives between jobs.

## Background

Every image build in this repo runs this:

```yaml
- uses: docker/setup-buildx-action@f87e5991... # v4.4.1
  with:
    driver: kubernetes
    driver-opts: |
      namespace=buildx-builder
      loadbalance=sticky
```

The `kubernetes` driver mints a new builder with a random name and
deploys a fresh `buildkitd` pod for each job, and
`docker/build-push-action`'s post step removes it afterwards. Live
from the cluster:

```
$ kubectl get deploy -n buildx-builder
NAME                                            READY   AGE
builder-9b21633b-f035-4783-8f05-9d453747db6a0   1/1     4m18s

$ kubectl get deploy -n buildx-builder -o yaml | grep -A2 resources
        resources: {}
```

Two consequences, and both are measured.

**It costs 33 to 34 seconds per job, every job.**

```
build-receiver  build job: 70s total, of which 33s is setup-buildx (47%)
build-web-admin build job: 97s total, of which 34s is setup-buildx (35%)
build-runner    build job: 338s total, of which 33s is setup
```

**There is no local content store.** No volumes are mounted, so
every build cold-starts `buildkitd` and round-trips the entire
layer graph through GitHub's Actions cache API over the internet.
That is the slowest cache path available, and it is the direct
cause of the situation in BOOP-403 and BOOP-405.

**It is unbounded.** `resources: {}` means no requests and no
limits. An unbounded BuildKit pod can consume an entire node, and
`node-5` is already at 56% CPU and 41% memory running production.
This is a production availability risk, not only a CI speed one.

### A PVC-backed builder cannot be created today

```yaml
# apps/dev-tools/github-runner/overlays/pugquilt/buildx-builder-rbac.yaml
rules:
  - apiGroups: [""]
    resources: ["pods", "pods/log", "pods/exec", "services", "configmaps"]
    verbs: ["get", "list", "watch", "create", "delete", "patch"]
```

There are no `persistentvolumeclaims` in the Role, so this ticket
has an RBAC prerequisite that is easy to miss.

## Scope

1. Add `persistentvolumeclaims` (and `persistentvolumeclaims/status`
   if the storage class needs binding read access) to the
   `buildx-builder` Role.
2. Add a StatefulSet in `buildx-builder` running
   `moby/buildkit:buildx-stable-1`, pinned to a digest rather than
   the floating tag, with:
   - a `ReadWriteOnce` PVC at `/var/lib/buildkit`;
   - `requests: {cpu: "2", memory: "4Gi"}` and
     `limits: {memory: "8Gi"}`. Bounded memory matters most;
     leaving cpu limit unset lets a parallel build step use the
     cores it needs;
   - a `nodeSelector` keeping it off the busiest node, or at least
     a spread constraint across nodes.
3. Register it as a named remote builder so the workflows can use
   it, and update the five build workflows to select it by name
   rather than provisioning per job.
4. Keep `loadbalance=sticky` semantics. Multi-node BuildKit needs
   the shared-state drivers; verify the registry backend from
   BOOP-403 is wired before enabling more than one node, because a
   filesystem-local content store does not work across nodes.

**BOOP-403 must land before this scales past one node.** A
`ReadWriteOnce` PVC pins the daemon to one node, which is fine and
is the right first step. Cross-node requires either a RWX volume or
a registry backend, and the latter is what BOOP-403 adds.

## Non-goals

- **No change to what gets cached.** `cache-to` and `cache-from`
  stay as they are. This ticket changes *where the builder runs*,
  BOOP-403 changes *where the cache goes*.
- **No BuildKit version bump.** Pin to a digest as part of this
  change so the StatefulSet does not silently pull a new builder,
  but do not upgrade the version.
- **No binpack driver.** A local, warm, single-node daemon is the
  goal. Spreading a build across nodes adds network cost to every
  layer and is a later optimization.
- **No change to `maxRunners`.** That is BOOP-396. The reason to do
  375 first is only that 8 unbounded BuildKit pods are worse than 3.

## Acceptance

- A build run takes under 3 seconds to reach `buildkitd` ready,
  against 33 seconds today.
- Two consecutive builds of the same image hit 100% cache locally
  with no `cache-from` configured at all, proving the content store
  is genuinely persistent.
- The builder pod reports non-zero `resources.requests` and a
  `resources.limits.memory` ceiling.
- A cold `build-runner` is faster than the 290s baseline even with
  an empty content store, because base images no longer need
  re-pulling.
- `kubectl get pvc -n buildx-builder` shows a bound claim with
  `Retain` reclaim policy, so a builder restart does not lose the
  cache.

## Risk

Medium, and concentrated in one thing: a shared content store is
shared state.

The failure modes, and their real likelihood:

- **Stale layers.** A warm local cache can serve a layer from a
  previous build that no longer matches the Dockerfile. BuildKit
  keys on content digests, so this is safe by construction. Do not
  work around a cache miss by clearing the store before looking
  further.
- **Disk exhaustion.** The runner image alone produces a multi-GB
  content store across all six images. Size the PVC for the whole
  set, not for one image, and alert on `kubelet volume stats` at
  85%. A full PVC fails builds in a way that looks like a BuildKit
  bug.
- **Eviction of production.** Mitigated by the resource requests
  in this ticket. Verify against `node-5` specifically, which is
  the tightest.

Do not attach the PVC to a node running production workloads
without a spread constraint. A single-node builder is fine; a
single-node builder that can squeeze the receiver is not.

## Related

- BOOP-396 — raise `maxRunners`; do this first or in the same
  window so the ceiling is never raised against unbounded pods.
- BOOP-403 — the registry cache backend, which is what makes
  multi-node possible.
- BOOP-404 — base-image mirrors through the registry.
- `docs/tickets/CI-AUDIT-2026-10-12.md` — the step timings and the
  live manifest excerpt.