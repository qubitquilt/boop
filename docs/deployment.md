# Deployment

How BoopPr gets built, published, and rolled out to clusters.

See also: [secrets.md](./secrets.md), [architecture.md](./architecture.md).

## Pipeline

```
unified tag vX.Y.Z (one wave, all surfaces)   push to main / PR / dispatch
        │
        ├──────────────► same builds publish `main` tags; sync no-ops
        ▼
┌────────────────────────────┐
│  .github/workflows/        │
│    build-<surface>.yaml    │  one workflow per image,
│                            │  computed tags
└──────────────┬─────────────┘
                │ docker buildx (remote driver → persistent
                │ buildkitd, buildx-builder ns) linux/arm64
                ▼
┌────────────────────────────┐
│  ghcr.io/qubitquilt/       │
│    boop-<surface>:tag      │  release: X.Y.Z, vX.Y.Z, stable
│                            │  (boop-cli: not in digest chain)
└──────────────┬─────────────┘
                │ workflow_run (on success)
                ▼
┌────────────────────────────┐
│  sync-image-digests.yaml   │  release runs only: resolves the
│  opens a PR against main   │  released version → sha256:...
└──────────────┬─────────────┘
                │ PR merges to main
                ▼
┌────────────────────────────┐
│  ArgoCD Application        │  polls main, syncs the overlay
│  cluster repo             │
└──────────────┬─────────────┘
                │
                ▼
    dev-tools namespace
    ┌────────────────┐
    │ Deployment     │ boop-receiver, boop-web-site
    │ Service        │ boop-receiver, boop-web-site (ClusterIP)
    │ IngressR.      │ booppr.com → boop-web-site (overlay);
    │                │ hooks.booppr.com → /webhook (overlay) + receiver-managed boop-webhook-<slug> CRs per tenant
    │ ConfigMap      │ boop-config, boop-runner-config
    │ Secret         │ boop-secrets (synced from OpenBao)
    │ RBAC           │ Role, RoleBinding, ServiceAccounts
    │ PriorityClass  │ boop-low / boop-medium / boop-high (BOOP-20)
    │ NetworkPolicy  │ default-deny + allow rules (base/network-policy.yaml)
    │ RustFS         │ StatefulSet + PVC + bootstrap-bucket Job in the rustfs namespace (BOOP-17)
    └────────────────┘
```

## Web site (booppr.com)

`apps/web-site` deploys like the receiver, minus the secrets and
volumes. It is a Next.js standalone server — prerendered static
content, no env wiring, no K8s API access.

- **Image**: `ghcr.io/qubitquilt/boop-web-site`, built by
  `build-web-site.yaml` from the repo-root context
  (`apps/web-site/Dockerfile`; the pnpm workspace files live at the
  root). Triggers on `apps/web-site/**` plus the workspace manifest
  files. Same arm64 build and computed tag scheme as the other
  images: the unified `vX.Y.Z` tag publishes `X.Y.Z`, `vX.Y.Z`, `stable`;
  a main push publishes `main`, `main-<shortsha>`.
- **Manifests**: `apps/k8s/base/web-site.yaml` (Deployment +
  ClusterIP Service :3003, probes on `/`, 25m/64Mi requests) and an
  `allow-web-site` NetworkPolicy (Traefik ingress only, no egress
  beyond DNS). The overlay routes `Host(booppr.com) ||
Host(www.booppr.com)` to it behind the `rate-limit-api`
  middleware.
- **Digest pin**: the overlay seeds the entry as `newTag: latest`;
  `sync-image-digests` converts it to a digest pin on the first
  unified release sync. The unified dispatch carries the one release
  version for every deployed surface and fails closed when any image
  lacks that version tag, so a pin never lands half-released.
- **Smoke after rollout**:
  `kubectl -n dev-tools run --rm --restart=Never --image=curlimages/curl -- curl -fsS http://boop-web-site:3003/ | head`
  and check the title is the BoopPr tagline.

## Deployment lifecycle

End-to-end, the unified release tag (`vX.Y.Z`) becomes a
running pod. A commit to `main` alone deploys nothing: it publishes
`main` image tags and stops there. Three systems are involved:
GitHub Actions (build + push), a follow-up GitHub Action (digest sync
via PR, release runs only), and ArgoCD (apply). Each owns one stage of
the chain.

### Workflow triggers

| Workflow             | Trigger                                                                                                                                    | Pushes image? | Runs when                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build-receiver`     | `push` to `main` (scoped to `apps/receiver`)                                                                                               | yes           | every commit that touches receiver code                                                                                                                                               |
| `build-receiver`     | `push` to `v*` tag                                                                                                                         | yes           | each receiver release; publishes `X.Y.Z`, `vX.Y.Z`, `stable`                                                                                                                          |
| `build-receiver`     | `pull_request` (scoped to `apps/receiver`)                                                                                                 | no            | PR builds, whatever branch the PR targets; fork PRs skipped                                                                                                                           |
| `build-runner`       | `push` to `main` (scoped to `apps/runner`)                                                                                                 | yes           | every commit that touches runner code                                                                                                                                                 |
| `build-runner`       | `push` to `v*` tag                                                                                                                         | yes           | each runner release; publishes `X.Y.Z`, `vX.Y.Z`, `stable`                                                                                                                            |
| `build-runner`       | `pull_request` (scoped to `apps/runner`)                                                                                                   | no            | PR builds, whatever branch the PR targets; fork PRs skipped                                                                                                                           |
| `build-runner`       | `workflow_dispatch`                                                                                                                        | yes           | manual re-run from the Actions tab; publishes `main`/`main-<shortsha>` from main (or `dev-<shortsha>` from another ref), never `:stable`                                              |
| `api-spec-drift`     | `push`/`pull_request` scoped to `apps/api`, `apps/receiver/internal/api`, `packages/api-client`                                            | n/a           | regenerates the Go + TS types from `openapi.yaml` and fails on drift; also runs `redocly lint`                                                                                        |
| `build-cli`          | `push` to `main` and `pull_request` scoped to `apps/cli` + `apps/api`; `push` on `v*` tags (path filters are not evaluated for tag pushes) | yes (on push) | builds/tests/pushes `ghcr.io/qubitquilt/boop-cli` from `apps/cli`. Never in the `sync-image-digests` chain: the CLI has no overlay pin to move, and its `workflow_run` is not watched |
| `build-web-admin`    | `push` to `main` and `v*` tags, and `pull_request` (scoped to `apps/web-admin` + `packages/**`)                                            | yes (on push) | builds the admin console image; the `checks` job (turbo lint / typecheck / test) runs unguarded, so a fork PR is still checked                                                        |
| `build-web-site`     | `push` to `main` and `v*` tags, and `pull_request` (scoped to `apps/web-site` + `packages/**`)                                             | yes (on push) | builds the marketing site image; same unguarded `checks` job                                                                                                                          |
| `build-web-tenant`   | `push` to `main` and `v*` tags, and `pull_request` (scoped to `apps/web-tenant` + `packages/**`)                                           | yes (on push) | builds the tenant console image; same unguarded `checks` job                                                                                                                          |
| `e2e`                | `push` to `main` and `pull_request` (scoped to the three web apps, `packages/ui`, `packages/api-client`, `e2e/**`, `e2e-codecept/**`)      | no            | the CodeceptJS suite; its `codecept` job is fork-guarded, so a fork PR skips it                                                                                                       |
| `sync-image-digests` | `workflow_run` of any of the five deployed builds, on `completed`                                                                          | n/a           | always exits success as a no-op; pins move only on explicit dispatch (see Release gate)                                                                                               |
| `sync-image-digests` | `workflow_dispatch` with the single `version` input                                                                                        | n/a           | pins every deployed surface at `image:<version>`, verified before any write; empty version fails closed (no `:stable` mode); rollback = dispatch the previous release version         |
| `release`            | `workflow_dispatch` (`version`/`dry_run` inputs)                                                                                           | n/a           | cuts the one `vX.Y.Z` tag, builds all six surfaces, syncs the fleet at that version only when all six builds are green, drafts then publishes the single release; no schedule         |
| `pinact`             | `push`/`pull_request` scoped to `.github/workflows/**`                                                                                     | n/a           | CI guard: fails when any `uses:` line is not pinned to a commit SHA                                                                                                                   |
| `ci-runner-guard`    | `push`/`pull_request` scoped to `.github/workflows/**` and `.github/scripts/**`                                                            | n/a           | CI guard: fails when a workflow introduces a GitHub-hosted `runs-on` (BOOP-378), and when a `pull_request` trigger carries a `branches:` filter (BOOP-388)                            |
| `image-pin-check`    | `schedule` (daily 02:00 UTC), `workflow_dispatch`, `push` to `main` and `pull_request` scoped to its files                                 | n/a           | periodic guard: verifies every committed image pin against GHCR and fails naming the reference, digest and file (BOOP-500)                                                            |

`prune-action-cache` (BOOP-247) was retired with BOOP-351: the setup
caches moved to the CI cache server (BOOP-347, see
[infrastructure.md](./infrastructure.md)) and the buildkit blobs to the
in-cluster registry, so nothing needs pruning against the 10 GiB
GitHub repo cap anymore.

The two image workflows are independently scoped via `on.push.paths:`
(QUB-119 / PR #166):

- `build-receiver` matches `apps/receiver/**` and
  `.github/workflows/build-receiver.yaml`.
- `build-runner` matches `apps/runner/**` and
  `.github/workflows/build-runner.yaml`.
- `build-cli` is its own scope, not a complement: `apps/cli/**`,
  `apps/api/**`, and its own workflow file. It previously carried a
  `paths-ignore:` deny-list (k8s / receiver / runner / docs), which
  meant any edit outside those — a web-tenant style tweak, for
  instance — fired a CLI build and test. The CLI is a self-contained
  Go module whose Dockerfile context is `apps/cli`, so nothing
  outside those paths can affect it. `api-spec-drift` is scoped the
  same way (`apps/api/**`, `apps/receiver/internal/api/**`,
  `packages/api-client/**`, its own workflow file); it previously
  had no path filter at all and ran on every push and PR.

**The pull-request trigger is not scoped to a branch (BOOP-388).** GitHub
matches a workflow's `on.pull_request.branches` filter against the pull
request's **base** branch, so a filter of `[main]` meant that a pull
request whose base was a topic branch — every stacked pull request —
never queued a build, a test or a vet job. Only the workflows without a
branch filter ran on those, so such a pull request showed `docs-format`
green and no other signal. The `pull_request:` trigger now carries no
branch filter; the `paths:` filters above already decide which workflow
runs, and every non-`main` branch in this repository is a topic branch
whose pull request needs the build. The `push:` triggers are unchanged.

**What still publishes an image.** A pull request never does: the build
jobs gate on `event_name != 'pull_request'`, the `push:` step of the
image build is false on a pull request, and `cache-to` stays empty.
Three events do publish, but only one deploys. A push to `main`
publishes `main` and `main-<shortsha>` tags; the
`sync-image-digests` gate treats that run as a no-op, so nothing
deploys. A push of the unified `vX.Y.Z` tag fires every build
workflow, each publishing `X.Y.Z`, `vX.Y.Z`, and its image's
`stable`; pins move only on the explicit sync dispatch sent after
the wave. A manual `workflow_dispatch` publishes from whichever
ref it targets — `main` tags from `main`, `dev-<shortsha>` from
any other ref — and never moves `:stable`.
**What a fork pull request gets.** The fork guard below skips the
guarded job on a fork pull request.

- The guarded jobs are the image build in every workflow that has one,
  the receiver's `test` and `vet` jobs, and the `e2e` suite.
- The unguarded jobs — the runner's `test`, the CLI's `test`, and the
  web apps' `checks` — still run, deliberately (QUB-136): a fork cannot
  use `packages: write`, so it cannot ship a green image, but it can
  carry a typecheck regression.
- A skipped job reports as skipped rather than passed, so a fork pull
  request never shows a green board it did not earn.

**The cost of dropping the branch filter.** Every pull request in a
stack now queues the full build matrix for the paths its diff touches,
so a seven-deep stack queues seven matrices rather than one. The path
filters keep each matrix to the workflow that owns the changed path, and
the `concurrency` group cancels a superseded run for the same pull
request, so the cost is the width of the stack rather than its depth.
What the stack can carry at once depends on the size of the
`boop-runner-set` pool and on the queue time behind it; a review that
waits too long for a runner fails the way the Job's deadline says it
should, and [operations.md](./operations.md) covers the queue-depth
signal an operator watches.

The image build steps also carry the fork guard:

```yaml
if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.fork == false
```

Fork PRs cannot use `packages: write`; the guard short-circuits the
build before `docker login` would fail.

### Self-hosted runners

CI jobs run on the ARC `boop-runner-set` Actions runner — an
AutoscalingRunnerSet owned by `homelab-infra`
(`apps/dev-tools/github-runner/overlays/pugquilt/`), not by this
repo. As of BOOP-156 it is sized `minRunners: 1` / `maxRunners: 8`,
and each runner pod requests 1 CPU / 2 Gi with a 4 Gi memory cap
and no CPU limit, so a parallel build step can burst. The
family-picnic scale set in the same overlay carries the same
requests and limits but no ceiling of its own.

GitHub bills hosted minutes and does not bill self-hosted minutes,
so a job on `ubuntu-latest` is a cost regression, not a style
choice. BOOP-378 moved every job in this repo onto ARC. Two scale
sets serve it: `boop-runner-set` for ordinary jobs, and
`boop-pg-runner-set` for `build-receiver`'s `test` job, whose pod
carries a `postgres:16-alpine` sidecar because GitHub `services:`
containers cannot start on a pod runner. The sidecar shares the pod
network, so the job keeps `localhost:5432` (HI-29 in
`homelab-infra` owns the manifest). `ci-runner-guard` fails any
workflow change that adds a hosted `runs-on`, so the bill cannot
creep back in unnoticed. The comments in the seven workflows that
carried a `branches:` filter say why it is gone.

Both guards live in
[`.github/scripts/ci-workflow-guard.sh`](../.github/scripts/ci-workflow-guard.sh)
and are proven by a contract test against fixtures, so the scans are
shown to catch a violation and not only that they run. A scan that cannot
run is reported as a failure, so a broken scan never reads as a clean
tree. The rule is that a `pull_request:` trigger selects on paths only:
a `branches:` or a `branches-ignore:` filter under it is a violation,
because GitHub matches both against the pull request's base branch. The
check's name is unchanged from when it only guarded hosted runners,
because a required status check pinned to the old name would never be
satisfied under a new one.

The 2026-10-12 audit measured 84% of self-hosted CI
wall-clock spent queued at the old `maxRunners: 3`; if queue waits
creep back up, check that overlay first. The audit and the
closeout ledger that tracks it moved to Kaneo as BOOP-179 when the
ticket files were retired in `08fcd3d`. The audit text is still
readable at
[`docs/tickets/CI-AUDIT-2026-10-12.md`](https://github.com/qubitquilt/boop/blob/d4c51f3/docs/tickets/CI-AUDIT-2026-10-12.md).
The web build workflows gate their image build on a
workspace `checks` job (lint, typecheck, unit tests — BOOP-159),
which also runs on this set.

### Release gate in `sync-image-digests`

`sync-image-digests` fires on every completed run of the five deployed
builds, but `workflow_run` events never move pins: the gate logs the
no-op and exits success. One explicit `workflow_dispatch` carrying
the single bare release `version` pins the fleet: release.yaml sends
it after a fully green build wave, and a human sends the same
dispatch to roll back to a previous unified release. An empty
version fails closed at the gate — there is no `:stable` mode, no
per-surface subset, and no bootstrap exemption: every deployed
surface must serve `image:<version>` or nothing is pinned.

The concurrency group still serializes runs on the shared sync PR
branch, now with `cancel-in-progress: false` so a stray run cannot
cancel a release tail.

### Main commit: build only, no rollout

1. Commit lands on `main` (direct push or PR merge).
2. The build workflows run conditionally on each commit's `paths:`
   filter, as before. Each publishing build runs its computed stamp
   step and pushes `main` and `main-<shortsha>`
   tags only — no `stable`, no `latest`. On `pull_request` events the
   build stays local and pushes nothing.
3. On completion, `workflow_run` fires `sync-image-digests`. Its
   release gate sees a non-release upstream, logs the no-op, and the
   run exits success without touching any pin.
4. Nothing deploys. ArgoCD sees no manifest change, and the running
   pods keep their digest pins. Rollout starts only at the unified
   release tag (next section).

Concurrency: `sync-image-digests` declares
`concurrency: { group: sync-image-digests, cancel-in-progress: false }`,
so runs serialize on the shared sync PR branch and a later run queues
behind an in-flight release instead of cancelling it. The workflow
also checks for an open digest PR before opening a new one, so two
simultaneous digest PRs cannot stack up.

### Release tag: `vX.Y.Z` to running

Releases are cut by the `release` workflow (next section). Pushing
the unified tag by hand is the manual image-only equivalent, not a
release: it fires every build workflow at once, moves each image's
`:stable`, creates no GitHub release, notes, or CLI binaries, and
burns the version (the release workflow refuses an existing tag):

```
git tag -a -m "BoopPr v0.2.0" v0.2.0
git push origin v0.2.0
```

Every build workflow matches the `v*` push trigger. Its computed
stamp step recognizes only a bare `vX.Y.Z` tag (plain semver, no
suffix), outputs `VERSION=X.Y.Z`, and publishes `:X.Y.Z`, `:vX.Y.Z`,
and `:stable` for its image. There is no `:latest` and no floating
major/minor tag. Per-surface tags (`receiver-v*` and friends) are
retired: a build from one stamps `dev-<shortsha>` and publishes dev
tags only. When the wave settles, dispatch the digest sync once with
every deployed surface at the one version; it resolves each
`image:X.Y.Z` through the Packages API, verifies GHCR serves that
digest, writes the pins, and opens the sync PR. Auto-merge arms
only after `@qubit-quilt-agent` or the repository owner
`@michaelruelas` approves the pin's current head (#1618 gate,
fail-loud when arming itself fails).

`:stable` is per-image and moves only when that image's release build
publishes it, so cutting `v1.0.1` after `v1.1.0` moves every image's
`:stable` back to the older bytes. Pin by digest (see Rollback) when
a surface must stay on an older version while newer releases publish.

Version tags are plain semver only: `vX.Y.Z`, with no pre-release or
build suffix. The build stamp keys on the exact tag shape — a tag
such as `v1.2.3-beta` does not match and stamps dev tags instead.
There is no supported pre-release flow; cut the plain `X.Y.Z` tag
(the release workflow only ever cuts that shape).

### Release workflow: cutting the tag

`release.yaml` cuts the one release tag so nobody pushes it by hand.
(Step-by-step operator procedure: [release-runbook.md](./release-runbook.md).)
It is dispatch-only — no schedule: OpenChamber, whose single-tag
model this follows, cuts releases by hand with no cron, and a
scheduled auto-cut has no place in a scheme where a human picks the
version and authors the notes. Inputs: `version` (bare
`<major>.<minor>.<patch>`, required) and `dry_run` (validate only).
The version choice is manual (a minor for new capability, a patch
for fixes on top of the last release); nothing is derived from
commit subjects.

Preconditions, all fail-closed before anything mutates: dispatch
from `main`, `changelog/<version>.md` merged and rendering (see
[changelog/README.md](../changelog/README.md) for the format;
`release-notes.sh` prints its headline title), and neither the
`v<version>` tag nor a GitHub release already exists.

The run pushes the annotated `v<version>` tag at the dispatch
commit, creates the draft release (title `BoopPr v<version>:
<headline>`, body from the changelog entry), dispatches all six
build workflows at the tag (tags pushed with `GITHUB_TOKEN` do not
trigger workflows), and polls the wave round-robin with a
1800-second deadline that starts at wave detection and a hard
outer cap of dispatch+3600 seconds. A failed or timed-out build
does not block the others, and the tag stays burned either way.
The CLI binaries (`boop-<version>-linux-amd64`,
`boop-<version>-linux-arm64`, `boop-<version>-darwin-amd64`,
`boop-<version>-darwin-arm64`, plus `boop_sha256sums.txt` generated
in the release workflow over exactly those four assets, built and
uploaded as an artifact by `build-cli`) attach to the draft
whenever the cli build succeeded — even on an incomplete wave.
Releases before the versioned naming (v0.2.0 and earlier) carry
bare names (`boop-linux-amd64`, `boop-linux-arm64`) and no checksums
file; `https://booppr.com/install.sh` falls back to the bare name
for those. Only a fully green wave publishes the release; immediately
after publish succeeds it dispatches `sync-image-digests` once
with `version=<version>`, and a failed sync dispatch fails the
job with the manual recovery command. An incomplete wave
therefore publishes nothing, dispatches no sync, leaves the draft
unpublished, and burns the tag: finish the failed builds at the
tag by hand, publish the release, and dispatch the sync, or fix
forward with a new version. Rollback is unchanged (see below);
verify it with `GET /api/version` and the receiver boot log.

### Why a PR for digest sync

The sync workflow could push directly to `main`. It opens a PR
instead so the repo's "changes must be made through a pull request"
branch protection rule is satisfied. The squash merge produces a
commit on `main` signed by the human merger, which satisfies the
`required_signatures` branch protection rule. The bot's
intermediate commit on the feature branch is not signed; debugging
bot-side SSH signing produced inconsistent signatures and was
abandoned in favor of this flow. The `skip-review` label bypasses
BoopPr's own review run; it does not bypass the CODEOWNERS gate:
the sync workflow arms auto-merge only once `@qubit-quilt-agent`
or the repository owner `@michaelruelas` has approved the pin's
current head (#1618), so the PR waits for that review or a manual
merge.

### Rollback

The documented path is a manual `sync-image-digests` dispatch with
`version` set to the previous unified release: every deployed
surface re-pins to `image:<version>` (fail-closed when any image
lacks that version), and the merge makes ArgoCD sync the new git
state. There is no `:stable` rollback mode; pinning by `:stable` is
gone with the per-surface scheme.

Pin a known-good digest directly:

```
# Resolve the digest for a known-good tag
DIGEST=$(docker buildx imagetools inspect ghcr.io/qubitquilt/boop-receiver:0.1.0 --raw | jq -r .manifests[0].digest)

# Edit apps/k8s/overlays/pugquilt/kustomization.yaml:
# - name: ghcr.io/qubitquilt/boop-receiver
# digest: $DIGEST
git commit -am "pin receiver to 0.1.0"
git push
# ArgoCD syncs
```

Pin the runner:

```
# Edit apps/k8s/base/config.yaml JOB_IMAGE to point at the desired tag
git commit -am "bump runner to 0.1.0"
git push
# ArgoCD syncs; next Job pulls the pinned image
```

The receiver rolls on the next sync. The runner is consumed on the
next Job submit (Jobs are not owned by ArgoCD, so there is nothing
to roll).

### JOB_IMAGE runtime resolution

The receiver reads `JOB_IMAGE` from the `boop-config` ConfigMap on
**every webhook submit**, not at startup. The Pod's `JOB_IMAGE`
env var is still wired through `configMapKeyRef`, but only as a
fallback for when the K8s API read fails. This avoids the
"ArgoCD syncs the ConfigMap but the receiver pod doesn't restart,
so the next Job pulls the old image" race that bit us on
2026-08-01 (PR #83).

The receiver's RBAC Role grants `configmaps:get,list,watch` in
`TARGET_NAMESPACE` only — `apps/k8s/base/role.yaml`. Reads are
namespace-scoped to `dev-tools`, so a compromised receiver cannot
enumerate ConfigMaps cluster-wide.

Cost: one extra `Get` per webhook. Webhooks are bounded by GitHub's
delivery rate (one per push per repo, in practice), and the read
returns from the API server's in-memory cache, so the latency
overhead is single-digit milliseconds.

### Self-heal for the runner image (QUB-122, retired)

`rebuild-runner-nightly.yaml` is retired and deleted. Its daily
dispatch of `build-runner` on `main` no longer promotes anything:
a main dispatch publishes `main`/`main-<shortsha>` tags only, never
`:stable`, and the digest-sync gate no-ops on it. That is the
unified scheme working as intended — main builds deploy nothing,
and only a `vX.Y.Z` release moves the pins.

Base-image rebuilds (for example a CVE fix in `ubuntu:24.04` with no
source change) are covered by cutting a fresh release: dispatch
`release.yaml` with the next patch version (a new release stamps
every surface with one version, runner included), or re-dispatch
`build-runner` at an existing release tag and re-dispatch the
digest sync for the runner. A manual `build-runner` dispatch on
`main` still refreshes the `main`/`dev-<shortsha>` tags for
inspection, but it cannot move `:stable` or the `JOB_IMAGE` pin.

### Periodic image pin re-check (BOOP-500)

`image-pin-check` (`.github/workflows/image-pin-check.yaml`) runs on a
daily schedule at 02:00 UTC, on `workflow_dispatch`, and when its own
script or workflow changes. It reads the committed pins from
`apps/k8s/base/config.yaml` (`JOB_IMAGE`) and
`apps/k8s/overlays/pugquilt/kustomization.yaml` (`images:` entries) and
runs the existing `verify-image-digest.sh` against GHCR for each. That
script reads the registry index and, for an index, its `linux/arm64`
child, so one call covers both layers.

A clean run is silent. A pin the registry no longer serves fails the
run with an annotation naming the image reference, the digest, and the
file that carries the pin. A missing or malformed pin is also a
failure, never a skip.

**Limits.** The check proves GHCR serves the digest to the workflow
identity. It does not prove the cluster's `ghcr-pull` imagePullSecret
can read it; that remains the sibling ticket's coverage. It runs at
most once a day, so a pin written and deleted between runs is only
named on the next run window. No new secret is used: the workflow's
`GITHUB_TOKEN` read path is the same one the sync workflow uses.

**Runbook.** If this check fails, the highlighted annotation names the
offending pin. Confirm the package still exists and is visible to the
workflow. A `sync-image-digests` dispatch with `version=<release>`
re-pins every deployed surface to that version; it fails closed and
leaves the previous pins in place when GHCR does not serve the
digest. If the package was deleted or hidden, the registry record
can still point at a digest GHCR no longer serves and the sync
still fails closed. In that case update the pin by hand from a
known-good digest.

## Image publishing

Six build workflows, one per image, plus the digest sync. Each
build runs on the `boop-runner-set` Actions runner and builds
`linux/arm64` only. See
[Deployment lifecycle](#deployment-lifecycle) for the full trigger
table and the order of operations.
Since BOOP-162 the builds drive one persistent, resource-bounded
`buildkitd` — a StatefulSet in `homelab-infra`
(`apps/dev-tools/github-runner/overlays/pugquilt/buildkit-builder.yaml`,
namespace `buildx-builder`) — through buildx's remote driver,
replacing the per-job ephemeral builder pod. Since BOOP-163 the
BuildKit cache lives on an in-cluster registry
(`buildcache.buildx-builder.svc:5000`, same overlay), with the GHA
cache kept read-only as a fallback; nothing is exported to the GHA
cache anymore.

Tags produced, per image. Each build workflow carries one identical
computed stamp step that derives VERSION, RELEASE, and the full
`image:tag` list from its own surface prefix:

| Trigger                    | Tags                        |
| -------------------------- | --------------------------- |
| push of `vX.Y.Z` tag       | `X.Y.Z`, `vX.Y.Z`, `stable` |
| push or dispatch on `main` | `main`, `main-<shortsha>`   |
| dispatch on any other ref  | `dev-<shortsha>`            |
| `pull_request`             | nothing pushed (build only) |

There is no `latest` tag and no floating major/minor tag. `:stable`
is per-image and moves only when that image's own release build
publishes it, so an operator can pin and roll each surface
independently — the receiver by its overlay digest, the runner by
editing `JOB_IMAGE` in the `boop-config` ConfigMap.
**Build stamps.** Every image build stamps a version and commit into
the image: a `vX.Y.Z` tag build stamps the bare `X.Y.Z`; any
other publishable ref stamps `dev-<shortsha>`; the commit is the
full SHA. The receiver logs them as `receiver_version` /
`receiver_commit` on its boot line and serves them at unauthenticated `GET /api/version` (also stamped onto `/health?deep=1` and the admin system-health body), the runner as `version` / `commit`
on `boop runner starting`, and the web images declare them as
`NEXT_PUBLIC_BOOP_VERSION` / `NEXT_PUBLIC_BOOP_COMMIT` build args.
The tenant and admin consoles display their own baked version in the
shell footer and fetch the receiver's stamp at runtime from
same-origin `GET /api/version`, appending it when the fetch succeeds
and omitting the segment on any failure; the marketing site displays
no version.
Checked-in version literals (the `package.json` `0.1.0`s, the chart
version) are cosmetic — the build stamp, and for releases the tag, is
the truth for what is running.

### Digest pinning

The default overlay does **not** track `:stable` (or any mutable tag)
directly. Instead, each image is pinned to a SHA digest:

```yaml
images:
- name: ghcr.io/qubitquilt/boop-receiver
digest: sha256:…
- name: ghcr.io/qubitquilt/boop-runner
digest: sha256:…
```

The `sync-image-digests` workflow (`.github/workflows/sync-image-digests.yaml`)
runs only on explicit dispatch with the single `version` input (the
release workflow sends it after a fully green build wave): it
queries the GitHub Packages API for that bare version's digest on
every deployed surface, verifies GHCR serves each one, updates
every pin, and opens the sync PR. An empty version fails closed at
the gate. Main pushes, PR builds, release-tag builds, and
branch dispatches reach it too and exit as no-ops. This is what
and branch dispatches reach it too and exit as no-ops. This is what
makes the K8s Deployment roll on a registry-only image change:
ArgoCD tracks the git manifest, the manifest changes, K8s sees a
diff in the pod template, the Deployment rolls.
The Packages API record is not the registry. A version can exist in that
record while GHCR answers `manifest unknown` for its digest, so the sync
logs in to `ghcr.io` and runs
[`.github/scripts/verify-image-digest.sh`](../.github/scripts/verify-image-digest.sh)
before it writes a pin. The script reads the manifest with
`docker buildx imagetools inspect`, which needs no Docker daemon, and for
an image index also reads its `linux/arm64` child. A digest that is
missing, unreadable, not JSON, or missing its arm64 manifest fails the
run and leaves the previous pin in place.

That check proves GHCR serves the digest to the workflow identity. It
does not prove the cluster's `ghcr-pull` imagePullSecret can read it, so
a rollout still fails if that credential lacks `read:packages` or the
package's visibility changed. Before BOOP-498 the sync wrote pins with
no registry read at all, which is how two unpullable digests landed on
`main`.

To pin a specific tag (e.g. for a hotfix rollback or a multi-cluster
pin to a known-good build), edit the overlay by hand:

```bash
# edit apps/k8s/overlays/pugquilt/kustomization.yaml to set the digest
# of the receiver or runner to the value of `docker buildx imagetools
# inspect <image>:<tag> --raw | jq -r .manifests[0].digest`
```

Or trigger `sync-image-digests` from the Actions tab with
`workflow_dispatch`: give it the single `version` input to pin
every deployed surface to that release (the rollback path is the
same dispatch with the previous release's version).

## Kustomize layout

```
apps/k8s/
├── base/                          cluster-agnostic
│   ├── namespace.yaml             Namespace: dev-tools
│   ├── serviceaccount.yaml        SA: boop-receiver, boop-job
│   ├── role.yaml                  Role + RoleBinding for boop-receiver
│   ├── network-policy.yaml        default-deny + allow-{dns,receiver,runner} (base)
│   ├── priority-class.yaml        boop-low / boop-medium / boop-high (BOOP-20)
│   ├── deployment.yaml            Deployment + Service + PVCs for boop-receiver
│   ├── config.yaml                ConfigMap: boop-config (JOB_IMAGE digest-pinned)
│   ├── kustomization.yaml         configMapGenerator, resources
│   ├── backup-cronjob.yaml        present in base/ but NOT in kustomization.yaml
│   │                              resources — the receiver's built-in backup loop
│   │                              (deployment.yaml) is the default; the CronJob is
│   │                              an alternative referenced from deployment.yaml
│   ├── rustfs/                    BOOP-17: RustFS in its own namespace —
│   │                              StatefulSet, PVC, bootstrap-bucket Job,
│   │                              namespace, network policy, configmap
│   └── runner-config/             packed into boop-runner-config ConfigMap
│       └── skills/boop/...
└── overlays/
    └── pugquilt/                  home cluster
        ├── kustomization.yaml     namespace: dev-tools, image digests
        ├── ingressroute.yaml      Traefik IngressRoute
        ├── middlewares.yaml       Traefik rate-limit + body-limit middlewares used by ingressroute.yaml
        └── tenant-pvc-storageclass.yaml  StorageClass: boop-tenant-nfs, the
                                          RWX class the onboarding PVCs bind
                                          through
```

### `base/`

- **Namespace:** `dev-tools`.
- **ServiceAccounts:** `boop-receiver` (long-lived) and `boop-job`
  (per-Job pod). Both reference `imagePullSecrets: ghcr-pull`.
- **Role:** `boop-receiver` can `create/delete/get/list/watch` `jobs`
  (batch), `get/list` `pods` + `pods/log` (core), full lifecycle on
  `leases` (coordination.k8s.io) and `persistentvolumeclaims` (BOOP-14),
  `get/list/watch` on `configmaps` (JOB_IMAGE runtime read), and
  `create/delete/get/list/watch` on `traefik.io/ingressroutes`
  (BOOP-22 router controller). Enough to dedupe by Job name, read pod
  logs, and own the per-tenant webhook routing. The `boop-job` SA needs
  no extra RBAC (the runner does not call the K8s API).
- **Deployment:** 1 replica, ports `8080/http`, env from
  `boop-config` and `boop-secrets`. Liveness + readiness probes on
  `GET /health` (initial delay 5 s / 2 s, period 10 s / 5 s).
  Resources: 50 m / 64 MiB requests → 200 m / 256 Mi limits.
- **Service:** `boop-receiver` ClusterIP on port 8080.
- **ConfigMap `boop-config`:** `LOG_LEVEL`, `PORT`, `JOB_IMAGE`
  (pinned to a `@sha256:` digest), `TARGET_NAMESPACE`,
  `TENANT_PVC_STORAGE_CLASS` (empty in base, so the cluster default
  applies; each overlay names its own class),
  `OPENROUTER_HTTP_REFERER`, `OPENROUTER_APP_TITLE`,
  `OPENROUTER_APP_CATEGORIES` (config.yaml:18-23). Plain text values;
  nothing secret here.

### `overlays/pugquilt/`

The home cluster. Pins to image digests (updated by the
`sync-image-digests` workflow on each unified release); pin a
specific digest by hand there. Sets `namespace: dev-tools` and adds the
`cluster: pugquilt` label (non-selector). Ingress: Traefik
`IngressRoute` for `Host(hooks.booppr.com) && PathPrefix(/webhook)`
→ `boop-receiver:http` on `websecure`.

It also declares `boop-tenant-nfs`, the StorageClass the onboarding
PVCs bind through, and points `TENANT_PVC_STORAGE_CLASS` at it. The
class is served by the cluster's `nfs-client-provisioner`. It is kept
separate from `nfs-shared` because that class also carries six
statically provisioned RWX volumes whose NFS backends are
unreachable, and a claim there can bind one of them instead of
provisioning. The receiver reads the value once at boot, so a
kustomize replacement copies it into the pod template annotation
`boop.qubit/tenant-pvc-storage-class`: changing the class changes the
template, which rolls the receiver. Any other `boop-config` value
still needs its own rollout, because env vars are not re-read.

To add a new cluster:

1. `mkdir -p apps/k8s/overlays/<cluster-name>`
2. Copy `overlays/pugquilt/kustomization.yaml` and adjust the image
   tags and label.
3. Copy `overlays/pugquilt/ingressroute.yaml` and
   `overlays/pugquilt/middlewares.yaml` (the IngressRoute references
   the middlewares) and adjust the host and TLS.
4. Add an ArgoCD Application in the cluster repo pointing at the
   overlay path.

### Helm chart

`chart/boop` (v0.1.0, **alpha** — Chart.yaml pins alpha until the chart
has deployed on at least one non-pugquilt cluster) is the deployable
surface for OTHER clusters. It wraps `apps/k8s/base` +
`apps/k8s/overlays/pugquilt/`: receiver Deployment + Service + ConfigMap

- PVCs + SA/Role/RoleBinding + NetworkPolicy, ingress modes `none` /
  `traefik` (IngressRoute + the same middlewares) / `nginx`, and an
  optional long-lived runner Deployment (default off). The per-PR review
  Job is intentionally NOT in the chart — `jobbuilder.go` owns that
  shape, so a code change rolls Jobs automatically. Secrets are
  pre-created refs; the chart never generates secret values. The home
  cluster (`pugquilt`) stays on kustomize; see `chart/boop/Chart.yaml`
  and `chart/README.md`.

## GitHub App setup

There is one platform App; each tenant installs it on its org
(BOOP-23). Required configuration:

- **Webhook URL:** per-tenant — `https://hooks.booppr.com/webhook/<slug>`
  (the slug is the tenant id; the receiver's Traefik IngressRoute
  controller creates the matching `boop-webhook-<slug>` CR). The legacy
  single-App URL was `…/webhook`, now `/webhook/legacy`.
- **Webhook secret:** stored KMS-encrypted in the tenant's row
  (`tenants.webhook_secret_enc`); the receiver decrypts it per
  delivery. `WEBHOOK_SECRET` in `boop-secrets` is only the legacy-path
  fallback.
- **Permissions:**
  - `Pull requests`: read & write (post comments, post review
    comments).
  - `Issues`: read & write (the status thread is an issue comment).
  - `Reactions`: read & write (the 👀 ack on a comment-triggered
    review — #1139; see
    [operations.md](./operations.md#comment-trigger-ack-reaction-boop-170)).
  - `Contents`: read & write (BOOP-163: clone + the auto-fix fix
    commit's push; read-only before that wave). Write expands what a
    prompt injection can do from read-the-repo to push-to-the-branch;
    the mitigations are structural (BOOP-158's bounds, one commit,
    BOOP-159's read-only git for the fixer agent, no force-push) and
    the commit itself is the audit record. The push path fails soft
    (a 414 becomes a skip comment, never a failed review), so a
    tenant whose App still reads only is unaffected.
  - `Metadata`: read (default).
  - Organization `Members`: **read & write is not needed — read
    only**. Required by the BOOP-87 admin admission check
    (`GET /orgs/{org}/memberships/{user}`). Without it every admin
    sign-in fails with a 502 — see
    [issue #371](https://github.com/qubitquilt/boop/issues/371).
- **Events:** `Pull request`, `Issue comment`, `Installation`,
  `Installation repositories`.
- **Setup URL** (the platform App's post-install redirect):
  `https://app.booppr.com/signup/done`. GitHub appends
  `?installation_id=<n>&setup_action=install`; the page polls
  `GET /api/signup/status` until the tenant row lands. Set it —
  every install provisions a tenant row (BOOP-114), so the
  landing always has somewhere to go.
  Leave **Redirect on update** off (see
  [secrets.md](./secrets.md#github-app-setup-walkthrough)). The
  `installation_id` is not trusted for identity — the endpoint
  only names a tenant, and the OAuth membership check is what
  admits anyone.
- **Callback URLs** (the platform App; BOOP-85): exactly
  `https://app.booppr.com/auth/callback` and
  `https://admin.booppr.com/auth/admin/callback`, wildcard
  matching off on both. The admin one keeps `/auth/admin/` — both
  console origins reach the same receiver, so the path selects the
  handler.
- **Member permissions (OAuth scopes):** none checked. The admin
  sign-in flow requests no OAuth scope; org ownership is read with
  the caller's own token, bounded by the App's installation
  permissions. The organization `Members: read` permission above is
  what makes that read succeed — a scope checkbox is not involved.
- **Installation:** per tenant org/repo. `GITHUB_APP_INSTALLATION_ID`
  is no longer read by the receiver itself, and no runner Job carries
  it: the receiver mints a narrowed installation token per Job from
  the tenant's installation id (held on the tenants row) and mounts
  it as a 0400 file the runner reads at handshake (BOOP-564).

The App's PEM private key (`GITHUB_APP_PRIVATE_KEY`) is stored in
OpenBao at `secret/dev-tools/boop`.

See [secrets.md](./secrets.md) for the full credential list and the
OpenBao wiring.

## ArgoCD wiring

ArgoCD Applications live in the cluster repo (`qubitquilt/homelab-infra`
or similar). One Application per cluster:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: boop-pugquilt
  namespace: argocd
spec:
  project: dev-tools
  source:
    repoURL: https://github.com/qubitquilt/boop.git
    targetRevision: main
    path: apps/k8s/overlays/pugquilt
  destination:
    server: https://kubernetes.default.svc
    namespace: dev-tools
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=false
```

The Application owns: the `boop-receiver` Deployment + Service, the
`boop-config` ConfigMap, the `boop-runner-config` ConfigMap, the
ServiceAccounts + Role, the Traefik IngressRoute, and the
`boop-secrets` sync from OpenBao. The Job is **not** owned by ArgoCD
— the receiver creates it on demand.

## Rollout

The full automated flow is documented in
[Deployment lifecycle](#deployment-lifecycle). This section covers the
manual paths: pushing a custom build and pinning by digest.

### Pushing a custom build

Build and push from a checkout:

```
cd apps/receiver
make docker-build docker-push IMAGE=ghcr.io/qubitquilt/boop-receiver:0.2.0
cd ../runner
make docker-build docker-push IMAGE=ghcr.io/qubitquilt/boop-runner:0.2.0
```

Then dispatch `sync-image-digests` with `version=<that release>`
to pin the new bytes fleet-wide (every deployed surface must
serve that version tag, or the sync fails closed); a main-push
workflow run no longer picks tags up on its own. For a one-off
single-image push, pin its digest by hand (next section) instead.
To pin the runner without re-tagging, edit
`apps/k8s/base/config.yaml` `JOB_IMAGE` to the new tag and push.

### Pinning a specific digest

```
DIGEST=$(docker buildx imagetools inspect ghcr.io/qubitquilt/boop-receiver:0.2.0 --raw | jq -r .manifests[0].digest)
# edit apps/k8s/overlays/pugquilt/kustomization.yaml:
#   - name: ghcr.io/qubitquilt/boop-receiver
#     digest: $DIGEST
git commit -am "pin receiver to 0.2.0"
git push   # ArgoCD syncs
```

The receiver is restarted by the Deployment rollout; the runner image
is consumed on the next Job submit. No coordination required.

## Image layout

| Image           | Base                                                          | Size             | Why                                                                                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `boop-receiver` | `gcr.io/distroless/static-debian12:nonroot`                   | small (~15 MB)   | Static, no shell, no package manager, non-root.                                                                                                                                                                                                                                             |
| `boop-runner`   | `ubuntu:24.04` + Node 26 + `@opencode/sdk` + `tokenade` 2.0.9 | medium (~275 MB) | The Agent SDK + Client SDK transitively (TypeScript types, the Node 26 stdlib). Ubuntu 24.04's glibc 2.39 is the floor; Debian 12's glibc 2.36 is too old. tokenade adds one static binary (about 53 MB), taken from its release's static musl tarball at build time with a pinned SHA-256. |

Both are built `linux/arm64` only. The cluster nodes are arm64; the
`boop-runner-set` Actions runners are arm64.

The runner image bakes the tokenade binary at `/usr/local/bin/tokenade`,
pins its auto-update off, and points its state at the per-review volume under
`/work/.tokenade`. See [`runner.md`](./runner.md#structural-index-tokenade)
for the index contract.

## Local K8s smoke test

```
# Receiver: run locally, point at a real cluster
export WEBHOOK_SECRET=$(openssl rand -hex 32)
export GITHUB_APP_ID=...
export GITHUB_APP_PRIVATE_KEY="$(cat /path/to/key.pem)"
export BOOP_JOB_TOKEN_SECRET=$(openssl rand -hex 32)
export BOOP_SESSION_JWT_SECRET=$(openssl rand -hex 32)
export KUBECONFIG=~/.kube/config
cd apps/receiver
make run   # ./bin/receiver on :8080

# In another terminal, forward smee.io → localhost:8080
smee --url https://smee.io/<channel> --target http://localhost:8080/webhook/legacy

# Then point the GitHub App webhook at the smee URL and open a PR.
```

## See also

- [secrets.md](./secrets.md) — credentials and OpenBao wiring.
- [architecture.md](./architecture.md) — runtime topology.
- [development.md](./development.md) — build / test commands.
