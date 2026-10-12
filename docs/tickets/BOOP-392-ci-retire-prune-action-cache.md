# BOOP-392: ci — retire prune-action-cache

## Goal

Delete the prune job once the registry cache from BOOP-390 has
actually drained the repository cache. Not before.

## Background

`prune-action-cache.yaml` is good work. It was written to solve a
real problem and its comments show exactly what was measured. It is
also losing that problem, which is why it needs replacing rather
than tuning.

It runs nightly at 03:30 UTC and prints what it found:

```
date        usage              freed by the job
2026-10-08  7.75 GiB / 306     0.81 GiB
2026-10-09  5.77 GiB / 329     (log truncated)
2026-10-10  9.85 GiB / 395     2.77 GiB
2026-10-11  10.34 GiB / 318     2.75 GiB   <-- over the 10 GB cap
2026-10-12  7.58 GiB / 313     0.00 GiB
2026-10-12  8.32 GiB / 346     (measured directly)
```

Three things went wrong that the job's own design could not have
anticipated.

**Growth outruns the budget.** The cap is `MAX_DELETE_SHARE: 0.4`,
so it can free at most 40% of usage a night. Growth is roughly
2.3 GiB a day. On 2026-10-10 it freed 2.77 GiB and on 10-12 it
freed 0.00 GiB, because at that moment there was nothing left
matching its rules.

**The cap went over.** 10.34 GiB on 2026-10-11 exceeds GitHub's 10
GB repository cap. Above the cap GitHub evicts least-recently-used
caches on its own, so the job is competing with a mechanism that
does not consult its rules.

**The deduplication rule is fighting a cause it cannot reach.**
The job identifies near-identical large blobs correctly. Running
its own clustering logic against live data:

```
cluster of 3: 142.6 MiB, 142.6 MiB, 142.6 MiB
cluster of 4: 235.8 MiB, 235.8 MiB, 236.1 MiB, 236.4 MiB
cluster of 2: 845.2 MiB, 845.2 MiB
```

Those are the same `ubuntu:24.04` base and the same ~845 MB
`toolchains` layer, re-exported under new chain IDs every rebuild
because `apps/runner/Dockerfile:267` runs `apt-get update` against
a rolling package set. Delete the duplicates today and the next
build writes new ones tomorrow. The job's `MAX_DELETE_SHARE` safety
cap is doing exactly what it was designed to do, which is why it
under-deletes: it is well-built for a problem it cannot solve.

BOOP-390 removes the cause. Once the buildkit blobs are gone from
the GHA cache, there is nothing left for this job to do.

## Scope

1. **Gate the deletion on measurement, not on BOOP-390 landing.**
   Confirm:

   ```
   gh api repos/qubitquilt/boop/actions/cache/usage
   ```

   reports under 1 GiB, and that no `buildkit-*` entries remain in
   `repos/{repo}/actions/caches`. Three days of stable readings,
   not one.

2. Delete `.github/workflows/prune-action-cache.yaml`.

3. Remove its row from the workflow table in `docs/deployment.md`
   and update `docs/tickets/README.md`.

4. Carry its reasoning forward. The comment block at the top of
   that file is the best written explanation of why BuildKit
   re-keys layers on an `apt-get` stage, and it belongs somewhere
   it will still be read. Move it onto the toolchains stage in
   `apps/runner/Dockerfile`, or into `docs/development.md`, rather
   than deleting it with the workflow.

## Non-goals

- **No deletion before BOOP-390 is verified.** This is the entire
  ticket. Removing the job while the cache is still at 8 GiB
  removes the only thing bounding it, and the next runs hit the cap
  with nothing reclaiming.
- **No replacement prune logic.** The registry's own retention does
  this. A second implementation of the same idea in two places is
  the problem, not the solution.
- **No change to the `prune-action-cache` job if BOOP-390 slips.**
  Leave it running. It is harmless, it costs 12 seconds a night,
  and it is the safety net.
- **No tuning of `KEEP_PER_SIZE` or the dedupe tolerances.** The
  rules are correct. They are cleaning up after a cause they
  cannot reach.

## Acceptance

- `gh api repos/qubitquilt/boop/actions/cache/usage` reports under
  1 GiB, stably, for three consecutive days before the job is
  deleted.
- `.github/workflows/prune-action-cache.yaml` does not exist.
- The BuildKit re-keying explanation survives in
  `apps/runner/Dockerfile` or `docs/development.md`.
- Two weeks after deletion, repository Actions cache usage has not
  climbed back above 2 GiB.

## Risk

Very low, and almost entirely conditional on ordering.

The only real risk is deleting it too early, which the first
acceptance criterion prevents. The residual case is deleting it
correctly and then discovering a new source of GHA cache growth.
That is why the last criterion asks for a two-week observation: it
is the difference between retiring a band-aid and assuming the
wound healed.

## Related

- BOOP-390 — removes the cause this job was compensating for.
- BOOP-387 — removes the misleading cache comment in the build
  workflows, next to the one this ticket preserves.
- `prune-action-cache.yaml` — the file being deleted, and the best
  available writeup of BuildKit chain-ID re-keying.