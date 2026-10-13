# BOOP-358: runners — index the base ref at tenant-repo onboarding

## Goal

Build the CodeGraph index once, at onboarding, against the
repository's default branch. Reviews then only ever sync.

## Background

**Measured, not assumed.** A full `codegraph init` on this repo
(495 files indexed, 8,497 nodes, 22,869 edges — Go + TS + TSX)
reports **1.2 s of indexing** and **4.6 s of wall clock** on an
Apple Silicon laptop; a repeat is 575 ms of indexing. So the
cold index is not the cost this ticket was originally scoped
against, and no argument here should rest on it being slow.
(The 4.6 s wall includes the CLI's own Node startup and worker
pool spin-up, which only the indexing path pays — a warmed
query is 0.14-0.32 s.)

The reason to index at onboarding anyway is structural, not
temporal: the review Job is a single-shot process with a hard
30-minute budget (`jobActiveDeadlineSecs = 1800`,
`jobbuilder.go:88`, `backoffLimit = 0`) and a 25-minute inner SDK
timeout. Anything a review can inherit from prior work should not
compete with the LLM calls for that budget, and the index is
exactly the kind of work that qualifies — it is per-repo,
content-addressed by SHA, and identical for every PR until the
base moves. Paying it once at onboarding keeps the review path's
new cost down to a `sync`.

The onboarding init Job (`buildInitJobForTenantRepo`,
`onboarding.go:173`) already clones the default branch and does a
full LFS pull into the per-tenant PVC. That is exactly the shape
this wants: a repo working tree, sitting still, with no diff to
review and no deadline pressure.

**Index the base ref, not the PR head.** The base ref is what the
author started from, so the graph describes the code as it
existed before the change. That keeps the indexed content
attacker-independent for the part of the pipeline that decides
*what to review* — a PR cannot add a `codegraph.json` that
excludes files from the graph its own review reads (BOOP-361
covers the head-side consequences).

### The path mismatch is worse than "the index is invisible"

The original note here framed the bug as "this ticket ships a
graph nothing reads". It is bigger: **the init Job's working tree
was invisible too.**

- The init Job mounted the PVC at `/work` with no `subPath`, so
  its clone landed at `<pvc>/repo`.
- Every review Job mounts with `subPath=<tenant>/<owner>-<name>`,
  so it reads `<pvc>/<tenant>/<owner>-<name>/repo`.
- Those are different directories. The review path's empty-PVC
  probe (`git rev-parse --git-dir`, `git.ts:274-311`) therefore
  failed on **every** review, and every review fell back to a
  full clone.

So BOOP-214's init Job was doing a full clone plus a full
`git lfs fetch --all` into a tree no review ever read, and every
review was paying the clone cost the init Job was supposed to
have amortized. The fix is the same either way — one `SubPath` —
but it is worth naming: this is a fix to BOOP-214/215 as much as
to this ticket.

## Scope

1. **Resolve the path mismatch.** Pick one canonical on-PVC repo
   path and make both Jobs use it. Prefer updating the init Job
   to mount with the same `subPath` the review Job uses, so the
   index and the working tree sit together under
   `<pvc>/<tenant>/<owner>-<name>/repo`. Verify against the
   empty-PVC probe in `git.ts:274-311`, which currently falls back
   to a full clone when `.git` is missing at the review path.
2. **Index after the LFS pull** in `runInitMode`
   (`apps/runner/src/lib/init_mode.ts`), before the `complete`
   POST. Run `codegraph init -y <repoDir>` via the new
   `buildCodeGraphIndex` helper in `lib/codegraph.ts`.
   - **`init`, not `index`.** `codegraph index` refuses to run
     before the project is initialized ("Run `codegraph init`
     first"); `init` creates `.codegraph/` and builds in one
     step.
   - `-y` is not optional: it is the documented non-interactive
     flag, and a Job has no TTY to answer a prompt on.
   - Timeout scaled to the job — 5 minutes
     (`CODEGRAPH_INDEX_TIMEOUT_MS`). Not the review Job's
     30-minute ceiling and not an unbounded wait. At the measured
     ~9 ms/file wall clock that covers roughly 30k files, which
     clears any realistic tenant repo. Revisit only if a real
     repo is big enough to hit it, and log at that point rather
     than guessing now.
3. **Fail-forward.** Wrap the index step in try/catch and log +
   continue on failure, exactly like the existing
   `git lfs install --local` fallback at `init_mode.ts:157`. A
   missing graph must never block onboarding — the repo still
   reviews fine without one. The `complete` POST proceeds either
   way.
4. **Log index stats** (`codegraph status --json`): file count,
   symbol count, elapsed ms, and the resulting
   `.codegraph/codegraph.db` size on disk. These numbers set the
   storage expectation for BOOP-360's rollout and are the first
   real measurement of index size on a tenant PVC — currently
   unknown.
5. **Never index on the review path.** If a review finds no
   `.codegraph/` (repo onboarded before this ticket, or the init
   Job failed), it proceeds with no graph. It must not build one.
   At the measured cost this is a defensible choice on speed and
   an indefensible one on consistency: an index built mid-review
   races the checkout the review already did. Keep the rule, and
   let the backfill path in Rollback handle the gap.

## Non-goals

- Syncing, querying, or injecting the graph into any prompt. That
  is BOOP-359 and BOOP-360.
- Handling repos that are already `OnboardingReady`. Those keep
  working; they get a graph the next time they are re-onboarded or
  via the manual re-index path in this ticket's rollback note.

## Rollback

If the path mismatch proves hard to untangle: build the index at
`/work/repo` in the init Job (today's behavior) and have the
review Job's empty-PVC probe re-index on first review. At the
measured ~9 ms/file (4.6 s for 495 files) that fallback is cheap
for ordinary repos and only bites on genuinely large ones — so it
is a real option, not just a last resort. Prefer the path fix,
but record which path shipped in the PR body.

Note what giving up on the path fix actually costs: it does not
merely lose the index, it reinstates the bug above. Every review
re-clones, and the init Job's full LFS pull stays unread.

## Status: shipped

Merged to main via PR #367 (`9760cd5`) — the wave is landed.

- `onboarding.go`: init Job's `/work` mount now carries
  `SubPath: tenantRepoSubPath(tenant, owner, name)`, so init and
  review resolve to the same on-PVC directory.
- `lib/codegraph.ts`: new shared wrapper (used by 338/339/340
  too).
- `init_mode.ts`: `buildCodeGraphIndex` after the LFS pull,
  before the `complete` POST, fail-forward.

### First real index measurement (this is what 336 and 341 needed)

| Metric | Value |
|---|---|
| Files indexed | 495 |
| Nodes / edges | 8,497 / 22,869 |
| Indexing time (CLI-reported) | 1.2 s cold, 575 ms repeat |
| Wall clock, cold | 4.6 s |
| `.codegraph/codegraph.db` | **31.5 MiB** (33,067,008 B) |
| Warmed query (`callers --json`) | 0.14 s |
| Languages detected | go, javascript, python, tsx, typescript, yaml |

Two things follow. The db is **31.5 MiB for a 495-file repo** —
against a 1 GiB Solo PVC that already carries the working tree,
the LFS cache and `.boop-cache/`, so index size is a real line
item, not a rounding error, and BOOP-357's 64 MB WAL valve is
well chosen (CodeGraph's default would have opened at 256 MB for
an index this size). And a warmed query is ~150 ms, so
BOOP-359's multi-call briefing costs well under a second — the
number that matters there is context, not clock.

Still unknown: what this looks like on a real tenant PVC (1-4 CPU,
shared RWX) rather than fast local I/O.

## Acceptance

- A fresh tenant-repo onboarding produces a `.codegraph/` visible
  at the path a subsequent review Job mounts, with a non-zero
  symbol count in the init log.
- A second review Job on that repo finds the existing index and
  does not re-run `codegraph index`.
- A repo whose index step fails still reaches
  `onboarding_state = ready` and reviews successfully.
- `codegraph status` output + db size pasted into the PR body —
  this is the measurement BOOP-360 needs.

## Related

- BOOP-357 (binary pin) — prerequisite.
- BOOP-214 (tenant PVC onboarding) — the init Job this extends.
- BOOP-215 (tenant PVC checkout) — the review-side path.
