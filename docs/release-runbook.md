# Release runbook — cutting a unified release

The operator sequence for shipping a staged batch: merge work to
`main` over time, then cut one unified release that carries it all
to production. This page is the canonical procedure. The mechanics
it drives live in [deployment.md](./deployment.md#release-workflow-cutting-the-tag)
(trigger table, tag shape, digest pinning, rollback), the notes
format in [changelog/README.md](../changelog/README.md), and the
short version in [development.md](./development.md#cut-a-release).
Asset lists live in deployment.md only — this runbook never
restates them, so it cannot drift from the workflow.

> **Core rule: merging to `main` is not a release.**
> Production moves only on a live `Release` dispatch. A merge
> publishes `main` image tags and deploys nothing. A changelog
> merge changes nothing in production. A `dry_run` dispatch
> changes nothing at all. Only the live dispatch — tag, build
> wave, publish, digest sync — moves the cluster.

## Before you start

You need: a checkout at current `main`, `gh` authenticated, and
about 30 minutes of attention for step 5. No cluster access is
needed; every cluster-side step in this runbook is read-only
verification. Times below are expectations on the current
`boop-runner-set` pool, not guarantees.

## Step 1 — Freeze the batch (~5 min)

1. Confirm what will ship: everything merged to `main` since the
   last release tag ships in this release, nothing else does.
2. **The tag captures `main` HEAD at dispatch time.** A merge
   that lands while you work through steps 2–4 rides along. If
   the batch must be exact, dispatch promptly after step 4, or
   merge nothing until step 5 finishes.
3. Confirm CI is green on `main` for the surfaces in the batch.

## Step 2 — Pick the version (~5 min)

Plain `<major>.<minor>.<patch>` only; the tag is `v<version>`.
Pick by content, never by calendar:

- **Patch** (`0.2.1`): fixes on top of the last release.
- **Minor** (`0.3.0`): new capability.
- **Major** (`1.0.0`): deliberate, maintainer-called only.

A version is never reused. Once the tag exists — even for a
failed wave — that number is burned forever (see Failure
handling). Check availability before authoring notes:

```sh
git fetch origin --tags
git tag -l 'v*' --sort=-v:refname | head -3
gh release list -L 3
```

## Step 3 — Author the changelog entry (~15–30 min)

One file, `changelog/<version>.md`, merged to `main` before any
dispatch. Format and renderer rules:
[changelog/README.md](../changelog/README.md) — frontmatter
`version` (must equal the file name) and `title` (two to six
words naming the headline change), then `### New` /
`### Improvements` / `### Fixes` / `### Misc` groups, one
user-visible change per bullet, area prefixes (`Chat:`,
`Runner:`) where they help, `(thanks to @login)` credits inline.

Drafting from the batch:

```sh
git log --oneline v<previous-version>..origin/main
```

Read the `feat`/`fix` subjects (ignore churn: digest bumps,
formatting, lockfiles). Compress each real change to one
bullet written for the person upgrading, not from the commit
subject. A user should be able to tell, from the notes alone,
what they get and what to watch for.

Preview the render — this is also the exact input the workflow
will use, and it fails closed on a malformed entry:

```sh
bash .github/scripts/release-notes.sh <version> /tmp/release-notes.md
```

## Step 4 — Maintainer approval, then dry-run (~2 min)

**Both are gates. Do not skip either.**

1. The maintainer approves the version number and the rendered
   notes. Dispatching live with unapproved notes is how wrong
   release copy reaches users; there is no edit-after-publish
   step in this procedure.
2. Dry-run dispatch. Proves, before anything mutates: dispatch
   is from `main`, the version is plain semver, the changelog
   renders, and neither the tag nor a release exists yet.

```sh
gh workflow run release.yaml --ref main -f version=<version> -f dry_run=true
```

## Step 5 — Live dispatch and watch (~10–30 min typical)

```sh
gh workflow run release.yaml --ref main -f version=<version> -f dry_run=false
```

Find and follow the run:

```sh
gh run list --workflow release.yaml -L 3
gh run view <run-id>            # status, jobs, step summary
gh run watch <run-id>           # follow to completion
```

Expected shape, in order:

1. **Validate** — the step-4 gates re-run fail-closed.
2. **Tag + draft** — annotated `v<version>` pushed at the
   dispatch commit; a _draft_ GitHub release created with the
   changelog title/body. Nothing is public yet.
3. **Six builds** — receiver, runner, cli, web-admin,
   web-tenant, web-site dispatched at the tag and polled
   round-robin. The wave clock starts when the last build is
   detected, with an 1800-second deadline from then and a hard
   outer cap of dispatch + 3600 seconds. A failed or timed-out
   build burns no siblings and blocks nothing else yet.
4. **Attach + publish (all-green only)** — CLI assets attach to
   the draft whenever the cli build succeeded, even on an
   incomplete wave. The release publishes **only if all six
   builds are green**.
5. **Digest sync** — immediately after publish, one
   `sync-image-digests` dispatch at this version opens the pin
   PR. Auto-merge arms after `@qubit-quilt-agent` or the repository
   owner `@michaelruelas` approves the pin (#1618 gate). Pins move
   only for a published release.

If the run ends without publish, stop and go to Failure
handling. Do not improvise a partial publish.

## Step 6 — Verify, in order (~10 min + settle time)

Agent-verifiable (report each with evidence):

1. Release is published (not draft) and carries its assets:
   `gh release view v<version>`.
2. Tag target == dispatch-time `main` SHA. The tag is annotated
   (`release.yaml` pushes `git tag -a`), so read the _peeled_
   commit, not the tag object — `git/ref/tags/v<version>` returns
   the tag-object SHA and mismatches on every healthy release:

   ```sh
   git fetch origin tag v<version>
   git rev-parse "v<version>^{commit}"
   ```

   Compare the output with the run's recorded head SHA. (The
   `git ls-remote origin "refs/tags/v<version>*"` line ending
   `^{}` is the same peeled commit.) Later merges ride along per
   step 1 — a mismatch here means a merge landed between approval
   and dispatch; name it, don't hide it.

3. A sync run exists for this version, and its pin PR merged:
   `gh run list --workflow sync-image-digests.yaml -L 3`,
   `gh pr list --search "update image digests"`.
4. Committed pins equal the GHCR digests for this version
   (overlay `images:` digests and `JOB_IMAGE` on `main` vs the
   Packages API version records) — the daily
   `image-pin-check` also proves GHCR serves them.
5. `/api/version` on app and admin answers with this version
   and the release commit. Allow a few minutes after the pin
   PR merges for ArgoCD rollout; a stale answer inside that
   window shows the previous version/commit and is expected,
   not a failure. Still stale after ~15 minutes is a failure —
   escalate, don't wait silently.

Maintainer-verifiable only (list as pending; never claim from
CLI evidence):

- Console footers show the new version on app and admin.
- The next review Job runs the new runner image and posts
  normally (first real PR after the release).

## Repeating: same-day and batch-tomorrow

- **Next release, same day:** pick the next unused version,
  write its own `changelog/<version>.md`, re-run steps 4–6.
  Nothing carries over except the procedure. Releases queue
  serially (`release` concurrency group, no cancel-in-progress):
  a second dispatch waits for the first to finish.
- **Batch tomorrow:** merge through the day as usual — merges
  deploy nothing (core rule above). Cut when the batch is
  worth shipping, with steps 1–6 unchanged. The cost is one
  full six-surface build wave per release, so batching a day
  of merges into one version is cheaper than releasing per
  merge — and is the normal shape.
- **Fix-forward after a failed wave** is just the next version:
  new number, new changelog, full procedure. The burned number
  is never retried.

## Rollback

Production rollback is one dispatch at the previous version —
no hand edits, no tag moves:

```sh
gh workflow run sync-image-digests.yaml --ref main -f version=<previous-release-version>
```

It re-pins every deployed surface to that version, fail-closed:
if any surface lacks that version tag, nothing is pinned. The
rollback is complete when the pin PR merges and `/api/version`
answers with the previous version/commit (see step 6 timing).
Hand-pinning a single digest (documented in
[deployment.md](./deployment.md#rollback)) remains the escape
hatch for one broken surface.

## Failure handling

- **Incomplete wave (one or more builds red/timeout):** the
  draft stays unpublished, no sync is dispatched, pins do not
  move, the tag is burned. Two exits, maintainer's choice:
  1. _Finish at the tag:_ rebuild the failed surface(s) at
     `v<version>` by hand (dispatch that build workflow at the tag
     ref). If cli was among the failures, its binaries never attached
     in the original run — download the rebuilt run's artifact and
     attach it to the draft **before** publishing (asset names per
     [deployment.md](./deployment.md#release-workflow-cutting-the-tag);
     `--clobber` replaces any same-name asset the original wave
     attached):

     ```sh
     gh run download <cli-run-id> --name boop-cli-binaries --dir cli-bin
     gh release upload v<version> cli-bin/* --clobber
     ```

     Then publish the draft, then dispatch the sync at this version.
     Use only when the failure is understood and the tag's code is
     exactly what should ship.

  2. _Fix forward (default):_ fix on `main`, cut the next
     version through the full procedure.
- **Sync dispatch failed after publish:** the release is live
  but pins did not move. Recovery is the manual dispatch, and
  the failed run prints it:
  `gh workflow run sync-image-digests.yaml --ref main -f version=<version>`.
  Cut no new release for this; the version is correct, only
  the pin step needs re-running.
- **Dry-run or validate failure:** nothing mutated. Fix the
  changelog, branch, or version choice and re-run step 4.

## Never-dos

- Never reuse a version number, for any reason.
- Never hand-push a `vX.Y.Z` tag as a release substitute. It
  moves image `:stable` tags only — no GitHub release, no CLI
  assets, no digest sync — and burns the version. Image-only
  emergencies use the hand-pin escape in
  [deployment.md](./deployment.md#rollback) instead.
- Never merge with `--admin` or bypass the pin PR's checks.
- Never `kubectl apply`/edit/restart anything on the live
  cluster as part of a release. Verification here is read-only;
  the pin PR + ArgoCD is the only path that moves production.
- Never publish a draft by hand to "save" a partial wave
  without the maintainer choosing Finish-at-tag explicitly.
