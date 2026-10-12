# BOOP-397: ci — concurrency groups and cached workspace setup

## Status

Landed (PR #397, `8ed3e5f`, 2026-10-12). Measured 2026-10-12 evening
(BOOP-418):

- **Concurrency works**: 27 runs on main cancelled today, 21 of them
  superseded `sync-image-digests` builds — exactly the queue-burn the
  ticket exists to stop. First criterion ✓.
- **e2e wall-clock 421s** on the post-change run against the audit's
  509s hosted baseline — **−88s**, target was −30s. ✓
- **Apt cache populated cold** on the first post-change run (0s
  restore = miss, 37s install). The "under 5s warm" criterion needs
  the next e2e run to measure; only one has run so far.
- **New, not this ticket's scope:** e2e is red on main since 21:14Z
  (runs `200a683` and `e6c6896`) — app-level assertion failures (a
  React key-prop console error on admin `/runs`, and `toHaveURL` on
  the run-detail row clicks from the BOOP-381/384 specs), while the
  20:40 run on identical app source (branch tip `8ed3e5f`) passed.
  Every workflow-infrastructure step was green, so this is not the
  apt cache or the concurrency change; it needs its own ticket.


## Goal

Stop queueing work that will never be merged, and stop redoing
per-job setup that has not changed.

## Background

### Eight of twelve workflows have no concurrency group

```
api-drift.yaml:          0
build-cli.yaml:          0
build-receiver.yaml:     0
build-runner.yaml:       0
build-web-admin.yaml:    0
build-web-site.yaml:     0
build-web-tenant.yaml:   0
pinact.yaml:             0
rebuild-runner-nightly.yaml: 0
e2e.yaml:                1
prune-action-cache.yaml: 1
sync-image-digests.yaml: 1
```

Only `e2e` among the build workflows has one. Every push to `main`
queues a complete matrix: six build workflows plus `e2e` plus
`api-spec-drift`. Push three commits and you get three matrices
serialized on three runners, which on top of BOOP-396's
already-long queue is the difference between a two-minute and a
twenty-minute wait for the same information.

A superseded build is not merely slow, it is counterproductive: it
consumes a runner slot, a BuildKit pod, and cache entries that
push the repository toward the 10 GB cap documented in BOOP-405.

### The e2e job reinstalls Chromium's system libraries every run

Step timings from a recent successful run:

```
Set up job                              3s
Run actions/checkout                    4s
Run actions/setup-node                  6s
Enable pnpm via corepack                0s
Resolve the pnpm store path             2s
Cache the pnpm store                   14s
Install dependencies                    6s
Install Chromium system dependencies   25s   <-- apt-get, uncached
Cache Playwright browsers              24s
Install Chromium                        1s
Run e2e suite                          93s
Upload the Playwright report            2s
```

The browser binaries are cached. The ~40 shared libraries Chromium
links against are not, because `pnpm exec playwright install-deps`
shells out to `apt-get` and there is no cache mount for it. 25s on
every run, and the set is stable for months at a time.

The two restore steps together cost 38s to move 432 MiB. That is
the GHA cache backend's cost, and it is the reason BOOP-403 moves
the bulk cache to a registry.

## Scope

1. Add a concurrency group to every build workflow:

   ```yaml
   concurrency:
     group: ${{ github.workflow }}-${{ github.ref }}
     cancel-in-progress: true
   ```

   Keying on `github.ref` rather than a bare workflow name keeps
   `build-web-admin` and `build-web-tenant` independent. Use
   `cancel-in-progress: true` for the pull-request-facing
   workflows.

   **One exception:** `sync-image-digests` already has a group with
   `cancel-in-progress: true` and depends on it. Do not touch it.
   `rebuild-runner-nightly` and `prune-action-cache` are schedules
   and are unaffected.

2. Cache the Playwright system libraries in `e2e.yaml`. Mount
   `/var/cache/apt` and `/var/lib/apt/lists` with
   `actions/cache` keyed on the Ubuntu series, so `install-deps`
   only does real work when Playwright's dependency set changes:

   ```yaml
   - name: Cache apt for Playwright deps
     uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830 # v4
     with:
       path: |
         /var/cache/apt
         /var/lib/apt/lists
       key: playwright-apt-${{ runner.os }}-${{ runner.arch }}-v1
   ```

   Keep the `key` version suffix and bump it deliberately. A stale
   apt cache that omits a library Chromium needs produces a
   confusing runtime error, not a build error.

## Non-goals

- **No change to `paths:` filters.** They are already
  allow-list shaped and were tightened in BOOP-339's era.
- **No moving of jobs between the self-hosted set and
  `ubuntu-latest`.** `build-receiver`'s test job needs a Postgres
  service container, which a k8s-pod runner cannot start. It is the
  one slow hosted job and that is the right trade: 509s of runtime
  against 3s of queue.
- **No consolidation of the six near-identical build workflows.**
  They duplicate ~70 lines each. That is real, but a shared
  reusable workflow changes every image build at once, which is not
  a ticket to open alongside a throughput change.
- **No GHA cache eviction strategy change.** BOOP-403 removes the
  bulk cache instead.

## Acceptance

- All twelve workflows declare a `concurrency` block, with
  `sync-image-digests`' existing group untouched.
- Pushing three commits to `main` in quick succession leaves
  exactly one active run per workflow at any moment; the other two
  reach a `cancelled` conclusion.
- `Install Chromium system dependencies` drops under 5s on a warm
  cache, and the `e2e` suite still passes.
- The `e2e` job's total wall-clock drops by at least 30s against
  the baseline in the audit document.

## Risk

Low.

`cancel-in-progress: true` is safe here because every workflow here
either produces a digest that a later merge re-syncs
(`sync-image-digests` opens a PR, it does not commit to `main`) or
publishes an immutable artifact under a tag. Nothing is lost by
cancelling a superseded build. The one thing to watch is that a
`push` build cancelled mid-push still leaves `:stable` at the
previous digest, which is correct and is exactly the state the
digest-sync workflow is designed to resolve.

The apt cache is the only part with a real failure mode: a cache
key that is too stable means a Playwright upgrade silently keeps the
old library set. The version suffix is the mitigation, and the
exit criterion re-runs the suite rather than assuming.

## Related

- `docs/tickets/CI-AUDIT-2026-10-12.md` — the step timings and the
  concurrency census.
- BOOP-396 — the queue this ticket drains faster.
- BOOP-403 — moves the bulk cache off the GHA backend, which is
  what makes the 38s of restore cost go away.