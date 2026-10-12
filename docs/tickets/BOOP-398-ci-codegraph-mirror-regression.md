# BOOP-398: ci — restore mirror.gcr.io on the codegraph stage

## Status

Landed (PR #385, `9fc74b7`).


## Goal

Remove the last bare Docker Hub reference, which is a regression
against a landed ticket's own acceptance test.

## Background

BOOP-339 moved every Docker Hub base image to `mirror.gcr.io`
after Docker Hub's anonymous quota killed two CI jobs on PR #359.
Its acceptance criterion is written into the ticket:

```
grep -rnE '^FROM (golang|node|ubuntu|debian|postgres):|^# syntax=docker/' returns nothing
```

Run against the tree today that returns exactly one hit:

```
apps/runner/Dockerfile:150:FROM ubuntu:24.04 AS codegraph
```

The `codegraph` stage was added later by BOOP-357 to install the
CodeGraph bundle. Every other stage in the same file uses the
mirror, and the file's own header carries the BOOP-339 comment
explaining why:

```dockerfile
# apps/runner/Dockerfile:1
# BOOP-339: the syntax frontend comes from mirror.gcr.io too —
# `docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file.
# syntax=mirror.gcr.io/docker/dockerfile:1.7
```

The BOOP-357 stage was written without that header in view. The
regression is one line and the BOOP-339 acceptance test already
catches it; the test just was not re-run.

## Why it matters beyond the quota

Three reasons, in descending order of how often they will bite.

1. **The 429 is real and has already happened twice.** The
   BOOP-339 ticket records `build-receiver` and `build-cli` both
   dying on Docker Hub 429s within seconds of each other, and a
   re-run five minutes later reproducing it. That pull happens
   from the BuildKit pod, whose egress is the cluster's, not from
   a GitHub-hosted runner. The cluster's shared egress makes it
   more exposed to the shared pool, not less.

2. **It is on the slowest build.** `build-runner`'s `Build and
   Push` is 290s, far longer than any other, and this stage is one
   of its inputs. It only runs on a cache miss, which is precisely
   when a CI run is already having a bad time.

3. **It defeats the redundancy BOOP-339 bought.** Every other base
   pull already goes through Google's cache. One bare reference
   means a build can still 429 even though the mitigation is in
   place everywhere else, which is the worst outcome: it looks
   handled.

## Scope

1. Change `apps/runner/Dockerfile:150` from `FROM ubuntu:24.04 AS
   codegraph` to `FROM mirror.gcr.io/library/ubuntu:24.04 AS
   codegraph`.
2. Extend the file's BOOP-339 header comment to name the codegraph
   stage, so the next reader knows the list is complete and knows
   what happens if they "tidy" it back.

Nothing else in the Dockerfile changes. The stage already
downloads through `curl` from pinned GitHub release URLs with
sha256 verification, which is unaffected.

## Non-goals

- **No digest pinning of base images.** `mirror.gcr.io` tracks
  upstream, and pinning is a larger supply-chain change that the
  BOOP-339 ticket considered and deliberately set aside. Revisit if
  the Google cache ever becomes a concern.
- **No change to the CodeGraph download itself.** The bundle's
  sha256 pin, telemetry flags and WAL valve are BOOP-357's
  contract and are already correct.
- **No `pinact` change.** That action governs `uses:` pins, not
  `FROM` lines.

## Acceptance

- BOOP-339's own grep returns nothing:

  ```
  grep -rnE '^FROM (golang|node|ubuntu|debian|postgres):|^# syntax=docker/' \
    apps/*/Dockerfile .github/workflows/*.yaml
  ```

- `apps/runner/Dockerfile` builds end to end and the resulting
  image is byte-identical to the current `:stable`, which proves
  the change altered the pull host and not the content.
- The `codegraph --version` smoke check in the runtime stage still
  passes, since that is what a broken mirror would fail first.

## Risk

Very low, and reversible in one edit.

The mirror serves the same Docker Official Image and the tag tracks
upstream. If it ever lagged, the symptom would be an older base
image, which is a security-patch question rather than a build
break. The `sha256sum -c` on the CodeGraph bundle would still
guard the artifact itself.

The failure mode of *not* doing this is the one already on the
record: a red `build-runner` that no maintainer can reproduce and
that clears on its own an hour later.

## Related

- BOOP-339 — the landed ticket whose acceptance criterion this
  violates.
- BOOP-357 — added the stage and the regression.
- `docker/hub-feedback#2414` — the Actions exemption leaks.