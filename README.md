# 🐾 BoopPr

> A loyal little pug who reviews your pull requests.

BoopPr (or just **Boop** to his friends) is the multi-tenant GitHub
App that reviews pull requests for every tenant that onboards him —
starting with the `qubitquilt` org. He sniffs out bugs, enforces style,
leaves gentle inline suggestions, and only ever approves the work he
would vouch for. Your human reviewers get a head start; you get a good
boy on the job.

The internal project here is `boop`. The GitHub App on the wire is
`BoopPr`. Same pug, different name tag.

## What Boop does

- **Multi-expert review** — one LLM walkthrough + the top-3
  matching experts from a 30-skill catalog (sequential calls,
  partial-failure tolerant), then a narrator that synthesizes
  them. A mechanical kill-filter drops rule-violating findings
  and a validator loop challenges the survivors (challenge →
  refine, bounded passes) before the narrator sees them. Each
  expert sees the same walkthrough as shared context, so the
  findings read as one voice.
- **Multi-tenant by design** — each tenant onboards its own
  GitHub App; events land on per-tenant webhook paths behind
  Traefik IngressRoute CRs, the API is session + RBAC gated, and
  the pricing ladder (per-tenant PriorityClass + daily cap) is
  enforced per tenant.
- **Persona** — light pug flourishes sampled from a curated
  pool. Used once per review in the summary's TL;DR or
  "What this PR does well". Never in inline comment bodies. See
  [`resources/persona.md`](./apps/k8s/base/runner-config/skills/boop/resources/persona.md).
- **Line-specific inline comments** — actionable feedback
  pinned to the diff, not a wall of prose in a summary.
- **Single summary post** — one short comment per PR with
  the headline findings.
- **Status thread (PR-opened triggers)** — a 🐾 "Boop's on
  the case!" comment is posted up front and PATCHed at each
  stage. Final stage is 🦴 on done, ❌ on failure.
- **Reaction mode (PR-comment triggers)** — when a user
  re-triggers via `@BoopPr review` on a comment, Boop
  reacts 👀 on the trigger and adds a single terminal
  reaction (🎉 on done, 👎 on failed) instead of a status
  thread. One reaction change, one notification.
- **At-mention re-review** — drop `@BoopPr review` on any
  PR comment to re-trigger him.
- **Re-review delta** — the runner diffs
  `previous_head_sha..head_sha`, not the full PR base.
- **Structural index (Tokenade)** — when the `code_graph` flag is on, each
  review builds a Tokenade index of the PR checkout for its structural
  briefing and affected-test list.

## Documentation

Full documentation lives in [`docs/`](./docs/README.md):

- [docs/README.md](./docs/README.md) — top-level map, one-screen overview.
- [docs/product.md](./docs/product.md) — public perspective, what the PR author sees.
- [docs/architecture.md](./docs/architecture.md) — system flow, components, failure modes.
- [docs/infrastructure.md](./docs/infrastructure.md) — infra map: what runs where, external deps, what breaks when.
- [docs/webhook-contract.md](./docs/webhook-contract.md) — events, dedup, status thread, output format.
- [docs/receiver.md](./docs/receiver.md) — Go webhook receiver (scoped).
- [docs/runner.md](./docs/runner.md) — Node PR-review worker (scoped).
- [docs/skills.md](./docs/skills.md) — the boop review skill + 30-skill catalog.
- [docs/workflow-engine.md](./docs/workflow-engine.md) — engine choice for the staged review (QUB-87).
- [docs/pricing.md](./docs/pricing.md) — the four-tier ladder (Solo → Enterprise).
- [docs/deployment.md](./docs/deployment.md) — K8s overlays, CI, image tags, ArgoCD, release lifecycle.
- [docs/operations.md](./docs/operations.md) — Lease runbook, retention/backup, operator procedures.
- [docs/secrets.md](./docs/secrets.md) — GitHub App + OpenBao wiring.
- [docs/development.md](./docs/development.md) — local dev, build, test, debug.
- [docs/cli.md](./docs/cli.md) — `boop` receiver CLI and `boop-local` reviewer.
- [docs/design/](./docs/design/README.md) — web design: styleguide, landing, signup, tenant + admin UX. Dark + lavender across all three surfaces; tokens in `packages/ui/src/tokens.css`.

## How it works

```
 PR opened ──▶ boop-receiver (Go) ──▶ K8s Job (boop-runner, Node)
                                            │
                                            ├── mints GitHub App install token
                                            ├── clones PR (tenant PVC or scratch)
                                            ├── walkthrough        (1 LLM call)
                                            ├── classify           (1 LLM call)
                                            ├── top-3 experts      (sequential LLM calls)
                                            ├── kill-filter + prior-findings (mechanical)
                                            ├── validator loop     (challenge → refine, ≤2 passes)
                                            ├── narrate            (1 LLM call)
                                            ├── ste-lint           (mechanical + polisher agent)
                                            ├── post summary comment
                                            └── post inline comments
```

- `apps/receiver/` — Go HTTP server. Answers per-tenant webhooks
  (`/webhook/{slug}`, slug-first HMAC verify), filters reviewable
  events, serializes per-repo reviews with a Lease, enforces the
  pricing ladder (daily cap + PriorityClass), and submits a Job per
  PR. Persists every run + telemetry to Postgres (BOOP-47) and
  gates the API behind session JWT + RBAC (see
  [secrets.md](./docs/secrets.md); optional via
  `BOOP_DATABASE_URL`).
- `apps/runner/` — Node.js one-shot worker. Clones the PR, runs the
  multi-expert pipeline through the embedded OpenCode host in-process, posts the
  result. File reads go through the
  [structural index](./docs/runner.md#structural-index-tokenade).
- `apps/cli/` — Go single-binary client for the receiver API
  (agent + human investigation); see [docs/cli.md](./docs/cli.md).
- `apps/web-site`, `apps/web-tenant`, `apps/web-admin/` — the
  Next.js surfaces (public site, tenant console, admin console). All
  three render the dark + lavender system from
  `packages/ui/src/tokens.css`; the two consoles share the `AppShell`
  primitive. See [docs/design/](./docs/design/README.md).
- `apps/api/` — the OpenAPI 3.1 spec both consoles are typed
  against, plus the codegen targets.
- `apps/k8s/base/` — Kustomize manifests (cluster-agnostic).
- `apps/k8s/overlays/<cluster>/` — per-cluster namespace
  - image tags. `pugquilt` is the home cluster. `chart/boop/` is
    the (alpha) Helm surface for other clusters.

## Image publishing

GitHub Actions on push to `main` or a `v*` tag:

- Push to `main` → builds and pushes `:latest` to
  `ghcr.io/qubitquilt/boop-{receiver,runner,cli}`
- Push tag `vX.Y.Z` → builds and pushes `:stable`, `:vX.Y.Z`, `:X.Y`, `:X`

The default overlay pins `:latest`. Bump to `:stable` or a specific tag
(`:v0.1.0`) for reproducible rollouts.

## Local dev

Receiver:

```sh
cd apps/receiver
make test    # go test ./...
make build   # go build -o bin/receiver ./cmd/receiver
```

Runner:

```sh
cd apps/runner
make install # bun install
make build   # bun x tsc -> dist/index.js
make test    # node --test (all tests)
make build-local-cli   # standalone OpenTUI reviewer -> bin/boop-local
make install-local-cli # -> ~/.local/bin/boop-local (plus boop-review alias)
```

CLI:

```sh
cd apps/cli
make build   # -> bin/boop
make test    # go test ./...
```

Web apps (pnpm workspace — do NOT run `bun install` at the root):

```sh
pnpm install
pnpm dev     # web-site :3003, web-admin :3001, web-tenant :3002
pnpm test:e2e   # CodeceptJS across all three surfaces
```

## Deploy

ArgoCD Application in the cluster repo points at this repo:

```yaml
source:
  repoURL: https://github.com/qubitquilt/boop.git
  path: apps/k8s/overlays/<cluster-name>
```

## Required secrets (via OpenBao ClusterSecretStore)

Stored at `secret/dev-tools/boop` in OpenBao:

- `webhook-secret` — legacy webhook secret (per-tenant Apps carry
  their own KMS-encrypted secret on the tenant row)
- `app-id` — platform GitHub App ID
- `private-key` — platform GitHub App private key (PEM)
- `openrouter-api-key` — for the LLM
- `runner-token` — gates `POST /api/runs/{id}/rerun` + the `/dashboard/*` gate
- `job-token-secret` — HMAC secret minting per-Job runner tokens (boot-required)

Set outside OpenBao (boot-required): `BOOP_SESSION_JWT_SECRET`
(session JWTs — see the wiring-gap note in
[docs/secrets.md](./docs/secrets.md)) and `BOOP_PLATFORM_ADMIN_IDS`
(GitHub user IDs allowed on `/api/admin/*`).

---

Give the codebase the good boy it deserves. 🐾
