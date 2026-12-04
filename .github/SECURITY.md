# Security Policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private reporting on this repository: go to
**Security** → **Advisories** → **Report a vulnerability**. That opens
a private channel with the maintainers and keeps the details off the
public timeline until a fix ships.

If the advisory form is unavailable, email `ops@qubitquilt.dev`.

### What to include

- What the issue is, and which component it touches (`apps/receiver`,
  `apps/runner`, `apps/cli`, `apps/web-*`, `packages/*`).
- The steps to reproduce it.
- The impact you believe it has: what an attacker gains, and what they
  need in order to reach it.

### What happens next

The maintainer confirms receipt, reproduces the issue, and assesses the
impact. A fix ships as a pull request, and the advisory is published
with credit to the reporter unless they ask to stay anonymous.

There is no published response-time SLA. If the report is a live
credential exposure or an authentication bypass, say so in the first
message and it is treated as urgent.

## Scope

This repository is the source for BoopPr, a multi-tenant GitHub App
that reviews pull requests. The code here runs in two places:

- **`apps/receiver`** — a Go service that receives webhooks, manages
  tenant onboarding, and creates a Kubernetes Job per pull request.
- **`apps/runner`** — a TypeScript pipeline that runs inside that Job
  and posts the review back.

Both run inside the maintainer's own cluster, and the credentials they
use are stored in OpenBao and delivered to the cluster by External
Secrets Operator. A vulnerability in this code can therefore affect
the cluster that hosts it, not only the review output. Reports about
the receiver's authentication, tenant isolation, or token minting are
in scope and are taken seriously.

### Out of scope

- Findings that need an existing administrator account to reproduce.
- The output of the review bot itself: a review that misses a bug, or
  a suggestion that turns out to be wrong.
- Denial of service by sending many pull requests to a tenant you do
  not own.
- Reports against dependencies that are already covered by a
  published advisory and a pending Dependabot update.

## Deployment notes

The repository is public. The running deployment is not, and the two
are not the same thing: the cluster, the OpenBao paths, and the
tenant data all live outside this repository. Nothing in this
repository is a credential, and the `secret-scan` workflow fails a
pull request that introduces one.

Findings about a credential that appears to have leaked from a
deployment rather than from this source are still worth reporting,
but they are an incident for the maintainers rather than a bug in the
code here.
