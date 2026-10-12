# BOOP-406: infra — self-hosted Turborepo remote cache on rustfs

**Lands in:** `homelab-infra`.

## Goal

Give Turborepo a remote cache the cluster owns, so the workspace
checks BOOP-399 adds are fast on the second run and on every
developer machine.

## Background

There is no Turborepo remote cache in this repository.

```
$ grep -rnE "TURBO_API|TURBO_TOKEN|TURBO_REMOTE" --include="*.yaml" \
    --include="*.yml" --include="*.json" --include="*.ts" .
(no matches)
```

`turbo.json` has no remote-cache block, and no workflow sets the
environment. Turborepo currently contributes nothing to CI:

- `turbo run build|lint|typecheck|test` is used only by developers
  locally, via the root `pnpm dev`, `pnpm build`, `pnpm lint`,
  `pnpm typecheck` and `pnpm test` scripts.
- The three web **Dockerfiles bypass turbo entirely**. They call
  `pnpm --filter @boop/web-admin build` directly
  (`apps/web-admin/Dockerfile:37`), so no image build consults
  turbo at all.
- Runner pods are ephemeral, so turbo's *local* `.turbo/` cache is
  empty on every job and never accumulates across runs.

### The enabling infrastructure already exists

`rustfs` is a three-replica S3-compatible object store running
in-cluster, deployed by BOOP-220 and wired for BOOP-221 and
BOOP-222:

```
$ kubectl get pods -n rustfs
rustfs-0   Running  21d
rustfs-1   Running  21d
rustfs-2   Running  21d

$ kubectl get svc -n rustfs
NAME      TYPE        CLUSTER-IP     PORT(S)
rustfs    ClusterIP   10.43.240.183   9000/TCP
```

It already has the parts a cache needs: a bucket bootstrap Job, a
retention window in its ConfigMap, a NetworkPolicy and an
ExternalSecret. A `turbo-cache` bucket is a second entry in an
existing bootstrap Job.

### The honest caveat

**This ticket has no effect until BOOP-399 lands.** Before that
ticket, nothing in CI invokes turbo, so a remote cache has nothing
to serve. The wave order in `CI-AUDIT-2026-10-12.md` places 385
after 378 for that reason.

Doing it earlier is not wasted work, it just is not measurable. If
it lands early, the signal to watch for is a developer running
`pnpm build` twice on a Mac and finding the second run instant,
which is the local-developer half of the win.

## Scope

1. Add a `turbo-cache` bucket to the existing rustfs bootstrap Job,
   with a retention window matched to the GHA prune's 14-day rule
   so the two mechanisms expire artifacts on the same schedule.
2. Deploy a Turborepo remote cache server against it. The
   maintained option is `ducktors/turborepo-remote-cache`, which
   speaks Turborepo's Remote Cache API and supports S3-compatible
   backends. It is a small HTTP service plus a metadata store.
3. Wire `TURBO_API` and `TURBO_TOKEN` into CI as repository
   secrets, and add a `turbo` block to `turbo.json` so local runs
   pick the same server up.
4. Document the local setup in `docs/development.md`, including
   how to point a laptop at the cluster (Tailscale is already
   deployed).

### On the token

`TURBO_TOKEN` is a write credential. Anyone holding it can poison
the cache for the whole repo, so it belongs in the existing
External Secrets path from BOOP-220 and never in the repo. Treat it
like the session secrets the AGENTS.md guidance already covers.

## Non-goals

- **No change to the web Dockerfiles.** They deliberately call
  `pnpm --filter` directly, and switching them to
  `turbo run build` would put a cache layer in the middle of an
  image build for no gain: the BuildKit layer already caches the
  install and the compile. Turbo's job here is the workspace checks,
  not the images.
- **No Vercel-hosted cache.** The point is that the cache lives in
  the cluster and costs no per-seat or per-GB fee.
- **No change to `turbo.json`'s task graph.** Only the remote-cache
  block and, if measurements show it is wrong, the `outputs` list.
- **No local disk cache on the runner pods.** The pods are
  ephemeral. A persistent `.turbo/` would need a PVC per runner,
  which is more complexity than the remote cache asks for.

## Acceptance

- A second `pnpm build` on a clean checkout with no local
  `.turbo/` reports `cache hit` for `@boop/ui` and
  `@boop/api-client`, and finishes materially faster than a
  `--force` run.
- The BOOP-399 `checks` job's second run against a warm remote
  cache is under half the cold-run time.
- The cache server pod shows no restarts across a week and its
  `turbo-cache` bucket holds artifacts with the 14-day retention
  being enforced.
- A deliberately corrupted cache artifact is rejected by turbo and
  the build falls back to a real compile rather than emitting
  broken output. **Verify this deliberately**, once. It is the
  difference between a cache and a supply chain.

## Risk

Low, with one risk that is genuinely specific to a shared cache.

**Cache poisoning.** A compromised or buggy job can write an
artifact that other jobs and every developer machine then trust.
Turborepo hashes inputs and validates on read, which mitigates
this substantially, but the acceptance criterion explicitly
verifies the rejection path rather than assuming it. This is also
why the token is a secret and why the server should not be exposed
beyond the cluster and Tailscale.

**The classic first-use problem.** A remote cache is pure overhead
until the second run. Measured against BOOP-399's cold baseline so
the ticket can be judged honestly: if `checks` goes from 20s to
25s cold and 8s warm, it paid for itself.

**Bucket growth.** Turborepo artifacts accumulate. The 14-day
retention matches the prune job's rule so artifacts expire on the
same schedule, and rustfs already has the ConfigMap pattern for
this.

## Related

- BOOP-399 — the ticket that gives this something to accelerate.
  Land it first.
- BOOP-277 — the pnpm workspace and Turborepo v2 scaffold.
- BOOP-220 — the rustfs StatefulSet and bucket this reuses.
- BOOP-403 — the same reasoning applied to the BuildKit cache:
  move the bulk off a metered third-party backend onto a PVC the
  cluster owns.
- `docs/tickets/CI-AUDIT-2026-10-12.md` — why this is last.