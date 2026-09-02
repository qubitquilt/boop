# boop-receiver

The half of BoopPr that listens. GitHub webhook receiver for the
BoopPr GitHub App: validates HMAC, filters `pull_request` and
`issue_comment` events, and submits a Kubernetes Job per PR.

The GitHub App posting reviews is **BoopPr**; this internal project
is `boop`. Same pug, different name tag.

## Build

```
make build
```

## Test

```
make test
```

## Container

```
make docker-build docker-push IMAGE=ghcr.io/michaelruelas/boop-receiver:latest
```

## Run locally

Requires a kubeconfig and a real `WEBHOOK_SECRET`:

```
export WEBHOOK_SECRET=$(openssl rand -hex 32)
export BOOP_JOB_TOKEN_SECRET=$(openssl rand -hex 32)
export BOOP_SESSION_JWT_SECRET=$(openssl rand -hex 32)
export KUBECONFIG=~/.kube/config
make run
```

The per-Job HMAC secret (`BOOP_JOB_TOKEN_SECRET`, BOOP-213)
and the session JWT secret (`BOOP_SESSION_JWT_SECRET`,
BOOP-241/250) are required for the receiver to boot;
both can be generated with `openssl rand -hex 32`.

## Endpoints

- `POST /webhook/{slug}` — per-tenant webhook entry point (BOOP-240). The Traefik IngressRoute the receiver emits routes `<Host>/webhook/<slug>` here; the slug is the tenant id and HMAC verify uses the tenant's encrypted secret. Handles `pull_request`, `issue_comment`, and the App-management events `installation` / `installation_repositories` (BOOP-241).
- `POST /webhook/legacy` — legacy single-App webhook entry point. Reserved for the BOOP-240 → BOOP-241 migration window; BOOP-241e drops it once every tenant has migrated.
- `GET /health` — liveness/readiness
- `GET /api/reviews` — snapshot of in-flight and recent review Jobs
- `GET /api/installations` — GitHub App installations (data layer)
- `GET /api/runs` — paginated run history (data layer)
- `GET /api/stats` — aggregations for the dashboard (data layer)
- `POST /api/runs/{id}/telemetry` — runner reports final token + cost
- `POST /api/runs/{id}/status` — runner reports lifecycle transitions

The data-layer endpoints need a writable `DB_PATH` (default
`/data/boop.db`); the runner POST endpoints additionally need a
`RUNNER_TOKEN` env var. See [docs/receiver.md](../../docs/receiver.md)
for the full contract.
