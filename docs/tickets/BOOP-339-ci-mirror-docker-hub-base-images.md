# BOOP-339: ci — pull base images from mirror.gcr.io, not Docker Hub

## Status

Landed (`7d76168`, 2026-10-09). Its acceptance grep has since regressed — BOOP-357's codegraph stage reintroduced a bare `ubuntu:24.04`; the restore is BOOP-398.


## Goal

Stop depending on Docker Hub's anonymous pull quota in CI. The
base images move to `mirror.gcr.io`, Google's pull-through cache
of the Docker Official Images, which has no anonymous cap.

**Shipped.** The original scope said to publish mirrors to
`ghcr.io/qubitquilt/base/*`. The maintainer chose `mirror.gcr.io`
instead: same effect, no new artifacts to publish or keep fresh.
The reasoning for both is kept below because the ghcr route is
still the stronger supply-chain answer if this is ever revisited.

## Background

On 2026-10-09, PR #359 (commit `66d38c4`) went red on two checks
that never ran any of the PR's code:

```
build-receiver / test — Initialize containers
  $ docker pull postgres:16-alpine
  Error response from daemon: toomanyrequests: You have reached
  your unauthenticated pull rate limit.
  (3 retries over 19s, all identical)

build-cli / test — Build image (smoke test)
  ERROR: failed to solve: golang:1.26-alpine: failed to resolve
  source metadata for docker.io/library/golang:1.26-alpine:
  unexpected status ... 429 Too Many Requests
```

Two unrelated jobs, two unrelated images, both 429 from
`registry-1.docker.io` within seconds of each other. Re-running
`build-cli` five minutes later reproduced the same 429, so "just
retry" is not a fix.

Docker Hub's anonymous quota is **100 pulls per 6 hours per IPv4
address or IPv6 /64 subnet**. GitHub-hosted runners are NAT'd
behind shared egress, so the whole runner fleet's anonymous
traffic draws on one pool. GitHub does hold an agreement that
exempts Actions runners from these limits, but Docker's own
tracking (docker/hub-feedback#2414) records that the exemption
leaks — notably through Docker-in-Docker — and has been reported
erratic on hosted runners since 2025. We are living inside that
leak.

Worth stating plainly: **this is not a code defect.** `build-cli`'s
`go vet ./... && go test ./...` passed before its Docker step
failed. `build-receiver`'s test step never ran at all — its Postgres
container could not start — so on that commit CI never verified the
receiver suite, only the local run did.

## The Docker Hub dependency

Every base image pulled anonymously on a normal CI run:

| Image | Used by |
|---|---|
| `golang:1.26-alpine` | `apps/cli/Dockerfile:1`, `apps/receiver/Dockerfile:9` |
| `debian:bookworm-slim` | `apps/receiver/Dockerfile:18` |
| `ubuntu:24.04` | `apps/runner/Dockerfile:72,103,138,186,396` |
| `node:22-bookworm-slim` | `apps/web-admin:9`, `apps/web-site:9`, `apps/web-tenant:10` |
| `postgres:16-alpine` | `.github/workflows/build-receiver.yaml:36` (service container) |

Already off Docker Hub: the `gcr.io/distroless/*` bases, which is
why this is only five images and not the whole set.

One full `build-receiver` run pulls `postgres`, `golang`,
`debian`, and `distroless`. Every `build-web-*` pulls `node`. A busy
afternoon across the repo clears the pool for everyone behind the
same egress.

## Scope

1. **Repoint** every Docker Hub reference at `mirror.gcr.io`:
   the five Dockerfiles' `FROM` lines, the `# syntax=`
   frontend directives (BuildKit fetches `docker/dockerfile`
   from Docker Hub before it reads the file — this bit us and
   is easy to miss), and the `build-receiver.yaml` Postgres
   service container.
2. **Keep the tags legible** — `golang:1.26-alpine` stays in the
   `FROM` line — so an upgrade still reads as the upstream
   version it is.
3. **Comment each change** with the BOOP-339 reason. A bare
   `mirror.gcr.io/library/...` in a Dockerfile looks like a
   mistake to the next reader, and someone will "tidy" it back
   to the short name.

### Not required for this route

The ghcr route needed a Dependabot `docker` ecosystem entry and
digest pinning, because publishing your own copies means nothing
keeps them fresh but you. `mirror.gcr.io` tracks upstream, so a
tag bump needs no automation.

## Non-goals

- No change to what any image contains. Verified digest-identical
  to the docker.io manifest at the time of the change.
- No vendoring images into the repo.
- No `docker/login-action` against Docker Hub. That buys a
  per-account quota (200/6h on Personal) but leaves CI dependent
  on a third party's rate limit and on a credential in the repo
  secrets. Moving the host removes the dependency instead of
  raising the ceiling.

## The ghcr alternative, kept on the record

Publishing to `ghcr.io/qubitquilt/base/*` is the stronger
supply-chain answer: content provenance becomes yours, and
digest pinning means a compromised registry cannot substitute an
image. It was not chosen because it needs five new repos, a
publish pipeline, and the Dependabot entry before CI goes green.
Worth revisiting if the Google cache becomes a problem.

## Acceptance

- No file under `.github/workflows/` or `apps/*/Dockerfile`
  contains a Docker Hub reference. `grep -rnE
  '^FROM (golang|node|ubuntu|debian|postgres):|^# syntax=docker/'`
  returns nothing.
- Each Docker image builds locally against the mirror —
  `apps/cli`, `apps/receiver`, `apps/runner` were built to prove
  it, since `cli` and `receiver` are the two CI builds that were
  failing.
- The Postgres service container starts from the mirror and the
  full receiver suite passes against it.
- The `FromBase` / digest parity is re-checkable: comparing the
  `docker-content-digest` of each `mirror.gcr.io/library/*` tag
  against the same tag on `registry-1.docker.io` yields equal
  digests.

## Risk

Low. The failure mode of the mirror lagging upstream is an older
base image — a security-patch question, not a build break, and
visible in a diff on the tag. The failure mode of this ticket NOT
landing is the one already hit: a red check on every PR until the
shared pool drains.

The real trade is trust. Images now arrive via Google's cache
rather than from Docker Hub directly. That is a second party in
the path where there was one. It is accepted because the images
remain the Docker Official Images, verified digest-identical, and
the alternative — no fix — is a CI that fails at random. Digest
pinning would close the gap entirely; the ghcr route is the way to
get it.

## Related

- The 2026-10-09 failure on PR #359 (`66d38c4`).
- `docker/hub-feedback#2414` (official images are NOT exempt from
  the anonymous limit, and the Actions exemption leaks).
- Docker Hub pull-rate docs (100/6h anonymous; 200/6h Personal;
  unlimited on Pro/Team/Business).