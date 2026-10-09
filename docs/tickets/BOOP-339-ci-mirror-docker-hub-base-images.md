# BOOP-339: ci — mirror the Docker Hub base images so CI stops rate-limiting

## Goal

Stop depending on Docker Hub's anonymous pull quota in CI. Every
base image the workflows need moves behind `ghcr.io/qubitquilt/*`,
which the repo already authenticates to and which has no anonymous
cap.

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

1. **Mirror** each Docker Hub base into `ghcr.io/qubitquilt/base/*`
   (e.g. `ghcr.io/qubitquilt/base/golang`, `.../base/postgres`,
   `.../base/node`, `.../base/ubuntu`, `.../base/debian`), each
   tracking upstream and each **pinned by digest** in the Dockerfile
   the way `distroless` is today.
2. **Repoint** the five Dockerfiles and the
   `build-receiver.yaml` service container at the mirrors.
3. **Keep the tags legible** — `golang:1.26-alpine` in a comment
   above each `FROM` — so an upgrade still reads as the upstream
   version it is.
4. **Extend `.github/dependabot.yml`** with a
   `package-ecosystem: docker` entry per build context. Today it
   covers only `gomod` / `npm` / `github-actions`, so without this
   the mirrors would silently rot on old patches. This is the
   step most likely to be forgotten and the reason the mirrors
   must be digest-pinned.

## Non-goals

- No change to what any image contains. These are byte-identical
  copies; only the registry host differs.
- No vendoring images into the repo.
- No `docker/login-action` against Docker Hub. That buys a
  per-account quota (200/6h on Personal) but leaves CI dependent
  on a third party's rate limit and on a credential in the repo
  secrets. Mirroring removes the dependency instead of raising
  the ceiling.

## Acceptance

- A `build-receiver` and a `build-cli` run make no request to
  `registry-1.docker.io`. Verified by reading the job log for
  `docker.io`, not by absence of failure — a green run is not
  proof, since the pool may simply have been available.
- The Postgres service container starts from the mirror and the
  full receiver suite passes against it.
- Every mirrored `FROM` is digest-pinned.
- Dependabot opens a PR when an upstream base publishes a new
  tag, proven by pointing one mirror at a deliberately stale tag.
- A deliberate 10-pull burst does not rate-limit.

## Risk

Low, and bounded. The failure mode of a stale mirror is an old
base image, which is a security-patch question, not a build
break — and Dependabot (scope item 4) is what keeps that honest.
The failure mode of this ticket NOT landing is the one we just hit:
a red check on every PR until the shared pool drains.

Worth flagging the trust change: these images now come from a
registry whose compromise we would own, rather than from Docker
Hub. Pinning by digest limits that to the mirroring step, not to
every pull. That trade is the reason digests are in scope and not
deferred.

## Related

- The 2026-10-09 failure on PR #359 (`66d38c4`).
- `docker/hub-feedback#2414` (official images are NOT exempt from
  the anonymous limit, and the Actions exemption leaks).
- Docker Hub pull-rate docs (100/6h anonymous; 200/6h Personal;
  unlimited on Pro/Team/Business).