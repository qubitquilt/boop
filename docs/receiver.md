# boop-receiver

Long-lived Go HTTP service. The half of BoopPr that listens.

See also: [README](../apps/receiver/README.md), [architecture](./architecture.md),
[webhook contract](./webhook-contract.md).

## What it does

1. Verify the `X-Hub-Signature-256` HMAC on every request.
2. Filter to `pull_request` events with reviewable actions and to
   `issue_comment` events that ask for a review with `@BoopPr review`.
3. Dedupe two ways — by GitHub delivery ID (the durable
   `webhook_events` claim is the authority, held under a five-minute
   claim lease; the 1h FIFO ring is only its in-memory fast-path cache)
   and by head SHA via the K8s Job API plus the `runs` table — so
   re-deliveries and duplicate heads are no-ops.
4. Submit the K8s Job; the runner creates the status comment and advances its progress checklist.
5. Submit a K8s Job that runs `boop-runner` against the PR head.
6. Number every review (`#1`, `#2`, …) so re-reviews get their own header
   instead of rewriting the original.

## Package layout

```
apps/receiver/
├── cmd/receiver/main.go          # entrypoint, boot checks, homelab seed, HTTP server
├── internal/
│   ├── auth/                     # BOOP-24: OAuth login/callback, session JWTs, RBAC middleware
│   │   ├── oauth.go              # login + callback, CSRF nonce, boop_session cookie
│   │   ├── admin.go              # BOOP-87: admin sign-in over the GitHub OAuth flow, org-ownership gate, boop_admin_session cookie
│   │   ├── session.go            # HS256 mint/verify, 24h TTL, refresh-on-use <6h, jti revocation
│   │   ├── logout.go             # POST /auth/logout
│   │   └── middleware.go         # RequireSession / RequireTenantRole / RequirePlatformAdmin
│   ├── kms/                      # BOOP-12: envelope-encryption boundary (noop provider today)
│   │   └── envelope.go           # Encrypt/Decrypt provider contract
│   ├── artifacts/                # BOOP-18: presign request/response helpers + artifact kinds
│   ├── tenantconfig/             # BOOP-30: tenant config schema, field validation, diffing
│   ├── store/                    # Postgres data layer (schema v45; pgx/v5 via database/sql)
│   │   ├── migrations.go         # v1..v44 DDL
│   │   ├── prs.go                # the PR entity (BOOP-29, promoted by BOOP-119)
│   │   ├── pr_findings.go        # PR-scoped findings + summaries (BOOP-120)
│   │   ├── tenants.go            # tenant rows, KMS ciphertext columns
│   │   ├── pricing.go            # BOOP-26: PlanSpec ladder
│   │   ├── tokens.go, feedback.go, reports.go, runs.go, retention.go, backup.go …
│   ├── github/                   # App creds, per-installation Client cache, App JWT mint
│   │   ├── manager.go            # AppConfig, installation-token cache
│   │   ├── client.go             # PR fetch, post/edit comment, react, CountPriorReviews
│   │   └── graphql.go            # BOOP-125: the receiver's first GraphQL caller (thread list + resolve)
│   ├── workflow/                 # BOOP-523..529: the durable orchestrator's DBOS context + review workflow
│   │   ├── config.go             # the wiring: system database, application name, pinned version, schema
│   │   ├── orchestrator.go       # the context's lifecycle: launch, health probe, drain
│   │   ├── review.go             # BOOP-525/BOOP-529: review workflow, ReviewQueue enqueue, terminal wake, status projection
│   │   ├── verify.go             # the system tables must be in the receiver's own database
│   │   ├── definition.go         # BOOP-535: the receiver's half of a workflow definition + the digest
│   │   └── spike/                # BOOP-521: the measured spike (opt-in, BOOP_DBUS_SPIKE=1)
│   └── webhook/
│       ├── handler.go            # webhook pipeline: slug resolve, HMAC, dispatch, Job submit / enqueue
│       ├── intent.go             # BOOP-524: ReviewIntent, JobName, WorkflowID, review-number resolution
│       ├── enqueue.go            # BOOP-526: durable workflow enqueue edge + queued-row rollback
│       ├── jobbuilder.go         # BOOP-21: builds the review Job in Go (no go:embed template)
│       ├── installation.go       # BOOP-23: installation/installation_repositories onboarding
│       ├── lease.go              # BOOP-16: per-tenant-repo Lease acquire/release
│       ├── onboarding.go         # BOOP-14: PVC + Lease + init Job provisioning
│       ├── k8s_reconcile.go      # terminal-Job pass (only orphan-marking and pending/queue dispatch gated under DBOS; failure_class/status/Lease still run)
│       ├── router_controller.go  # BOOP-22: Traefik IngressRoute controller (boop-webhook-<slug>)
│       ├── jobtoken.go (BOOP-13 mint/verify), runs_get.go, runs_post.go, loops.go,
│       │   tenant_api.go, artifacts.go, reviews.go, kube.go, metrics.go,
│       │   fix_prompt.go (BOOP-481: the agent fix-prompt renderer) …
│       └── *_test.go
├── go.mod                        # go 1.26.0
├── Dockerfile                    # golang:1.26-alpine builder, distroless/static, CGO=0
└── Makefile                      # build / test / vet / docker
```

There is no `job-template.yaml` and no `go:embed`. `jobbuilder.go`
builds the K8s Job object in Go per request (BOOP-21); per-tenant
variation (PriorityClass, resources, deadline) is data, not template
placeholders.

## HTTP API

Registered in `cmd/receiver/main.go` (`mux.HandleFunc`), grouped:

| Group                           | Method         | Path                                                                                                                                                                                                                                                                                                                                                                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook                         | POST           | `/webhook/{slug}`                                                                                                                                                                                                                                                                                                                                                                          | Per-tenant GitHub webhook. HMAC verified against the tenant's KMS-decrypted secret.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Webhook                         | POST           | `/webhook/legacy`                                                                                                                                                                                                                                                                                                                                                                          | Legacy single-App path for the migration window (`BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1`). A bare `/webhook` is a 404 (main.go:344-356).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Health                          | GET            | `/health`                                                                                                                                                                                                                                                                                                                                                                                  | Liveness/readiness. Returns `200 ok`. Used by the K8s probes. `?deep=1` runs the store's deep check and reports the durable orchestrator's system database as `disabled`, `reachable` or `unreachable` (BOOP-523); an unreachable system database answers 503, because a receiver that cannot reach it cannot orchestrate a review.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Version                         | GET            | `/api/version`                                                                                                                                                                                                                                                                                                                                                                             | Unauthenticated (no session middleware, like `/health`): the receiver's own build stamp `{version, commit}` — the stamped version and the full commit SHA. Reports only the receiver surface; the runner, CLI, and web surfaces stamp their own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Health                          | GET            | `/metrics`                                                                                                                                                                                                                                                                                                                                                                                 | Prometheus metrics, including the #872 SLO counters documented in [operations.md](./operations.md#receiver-slo-metrics-and-alerts-872) (review success by tenant, submission failures, telemetry 4xx, active-deadline deaths).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Auth (BOOP-24/BOOP-86)          | GET            | `/auth/tenant/{slug}/login`, `/auth/callback`                                                                                                                                                                                                                                                                                                                                              | Per-tenant GitHub OAuth; callback issues the `boop_session` cookie. The callback path is **static** — the tenant rides the `boop_oauth_tenant` cookie Login seeds, so one registered callback URL serves every tenant and a new tenant needs no new registration. `login?cli=1&client_id=&state=&port=` starts the CLI loopback flow (BOOP-46): the callback 302s to `http://127.0.0.1:<port>/callback` with a one-time code instead of a cookie.                                                                                                                                                                                                                                                                                                       |
| Auth (BOOP-46)                  | POST           | `/auth/tenant/{slug}/cli-callback`                                                                                                                                                                                                                                                                                                                                                         | Trades the loopback exchange code (`{code, state}`) for `{session_jwt, tenant_id, role, expires_at}`. Single-use, 2 min TTL; re-checks the tenant's `allowed_cli_client_ids`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Skills (BOOP-49)                | GET            | `/api/tenants/{id}/skills`                                                                                                                                                                                                                                                                                                                                                                 | The settings page's resolved skill list — tier-filtered, allow-listed, packet-ceiling-stamped (member gated).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Skills (BOOP-49)                | GET/PATCH      | `/api/admin/skills[/{name}]`                                                                                                                                                                                                                                                                                                                                                               | Skill catalog CRUD (platform-admin). PATCH audits `skill.<name>.update`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Skills (BOOP-49)                | PATCH          | `/api/admin/tiers/{tier}`                                                                                                                                                                                                                                                                                                                                                                  | The tier's packets-per-review ceiling (`tier_skill_quotas.max_packets_per_review`, BOOP-1370; review caps stay with the BOOP-10/BOOP-21 gates). Audited `tier.<tier>.update`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Skills (BOOP-49)                | GET/PATCH      | `/api/admin/pr_type_experts[/{pr_type}]`                                                                                                                                                                                                                                                                                                                                                   | The PR-type → default-skill-pool map (`pr_type_experts`, platform-admin). PATCH replaces one pool; every named skill must exist in the catalog. Audited `pr_type_experts.<pr_type>.update`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Personas (BOOP-48)              | GET            | `/api/tenants/{id}/personas`                                                                                                                                                                                                                                                                                                                                                               | The persona picker's data — personas whose `tier_min` the tenant's plan covers (member gated).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Personas (BOOP-48)              | GET/PATCH      | `/api/admin/personas[/{id}]`                                                                                                                                                                                                                                                                                                                                                               | Platform persona CRUD (platform-admin). PATCH audits `persona.<id>.update` with the body diff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Personas (BOOP-48)              | POST           | `/api/admin/personas/{id}/preview`                                                                                                                                                                                                                                                                                                                                                         | One model-produced finding under the proposed persona + addendum (BOOP-44's preview pane). 10 calls/hour/admin; the platform key pays.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Profiles (BOOP-548)             | GET            | `/api/admin/profiles`                                                                                                                                                                                                                                                                                                                                                                      | Read-only platform runner profile registry (`{profiles: [...]}` with name, engine, token permissions, repository scope, enabled tools, deadline, resource class; platform-admin gated).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Profiles (BOOP-548)             | GET            | `/api/tenants/{id}/profiles`                                                                                                                                                                                                                                                                                                                                                               | Read-only runner profiles available to this workspace (`{profiles: [...]}`; member gated).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Auth (BOOP-46)                  | POST           | `/auth/tenant/{slug}/refresh`                                                                                                                                                                                                                                                                                                                                                              | Session-gated refresh for the CLI; answers the fresh JWT in the body. The path slug must match the session's tenant claim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Auth (BOOP-24)                  | POST           | `/auth/logout`                                                                                                                                                                                                                                                                                                                                                                             | Revokes the session jti.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Auth (BOOP-87)                  | GET            | `/auth/admin/login`, `/auth/admin/callback`                                                                                                                                                                                                                                                                                                                                                | Platform-admin sign-in over the same GitHub OAuth flow the tenant surface uses, with the platform App's credentials. The `redirect_uri` comes from `BOOP_ADMIN_UI_URL` (`admin.booppr.com/auth/admin/callback`), **not** `PUBLIC_API_URL` — the admin console proxies `/auth/*` same-origin. The callback requires ownership of the `qubitquilt` org on the fresh access token, then issues the `boop_admin_session` cookie. No IdP, no `platform_admins` lookup; a signed-in non-owner gets a receiver-rendered 414 page and a GitHub lookup failure is a 502 (fails closed).                                                                                                                                                                          |
| Auth (BOOP-36)                  | POST           | `/auth/admin/logout`                                                                                                                                                                                                                                                                                                                                                                       | Revokes the admin session jti and clears the admin cookie.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Auth (BOOP-24)                  | GET            | `/api/me`, `/api/me/tenants`                                                                                                                                                                                                                                                                                                                                                               | Verified session claims (`/api/me`); live store memberships behind a 60s cache on `/api/me/tenants` (BOOP-78 landed — `RequireTenantRole` additionally re-resolves per route).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Tenant API (BOOP-25)            | GET/PATCH      | `/api/tenants/{id}`, `/api/tenants/{id}/config[/{field}]`, `/api/tenants/{id}/runs`, `/api/tenants/{id}/prs`, `/api/tenants/{id}/prs/{owner}/{repo}/{number}` (BOOP-122 detail), `/api/tenants/{id}/runs/{runID}/feedback`, `/api/tenants/{id}/reports/{by-model,by-skill,by-user,by-repo}`, `/api/tenants/{id}/audit`, `/api/tenants/{id}/kpis`, `/api/tenants/{id}/runs/{runID}/summary` | Session + role gated (member or admin per route). Includes on-demand review `POST /api/tenants/{id}/prs/{owner}/{repo}/{number}/review`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Run detail (BOOP-38)            | GET            | `/api/tenants/{id}/runs/{runID}`, `.../findings`, `.../telemetry`                                                                                                                                                                                                                                                                                                                          | Member gated; plain store reads scoped via `assertRunInTenant` (cross-tenant run ids are 404, never 414). Both run list and detail expose `facet` (defaulting to `review`, BOOP-548). Telemetry is the aggregate row + per-skill lens rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Models probe (BOOP-39)          | POST           | `/api/tenants/{id}/models/test`                                                                                                                                                                                                                                                                                                                                                            | Tenant-admin gated. Probes OpenRouter's models list with the platform key (`BOOP_OPENROUTER_API_KEY` on the receiver Deployment); unknown model is a 411 naming the field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Skill catalog (BOOP-39)         | GET            | `/api/skills`                                                                                                                                                                                                                                                                                                                                                                              | Session gated (no tenant scope). The 30 review-skill ids derived from the same generated slice the Job builder mounts (`skillvolumes_gen.go`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Model providers                 | GET/PUT/DELETE | `/api/tenants/{id}/providers`, `/api/tenants/{id}/providers/{slot}`                                                                                                                                                                                                                                                                                                                        | Tenant-admin gated. Two slots: `review` and optional `classification` (absent = Decisions off). Keys are write-only and KMS-sealed; GET returns fingerprints and stamps. `custom` needs an HTTPS `base_url`; loopback/private/link-local hosts (including trailing-dot FQDNs and legacy numeric IPv4 forms) are rejected. Changing the provider, base URL, or protocol requires a new key. Profiles are stored only: no review or classification path reads them yet, so a PUT does not change Job behavior.                                                                                                                                                                                                                                            |
| Secrets (BOOP-40)               | GET/PUT        | `/api/tenants/{id}/secrets`, `/api/tenants/{id}/secrets/{kind}`                                                                                                                                                                                                                                                                                                                            | Tenant-admin gated. GET returns fingerprints + stamps only; PUT KMS-encrypts before the store sees bytes and audits `secret.update`. `kind: openrouter` first; the decrypted key rides a per-Job Secret the next Job mounts as a file (BOOP-293), with the platform key as the fallback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Tenant repos (BOOP-41)          | GET/POST       | `/api/tenants/{id}/repos`, `.../{owner}/{name}/resync`, `DELETE .../{owner}/{name}`                                                                                                                                                                                                                                                                                                        | Tenant-admin gated. POST paths reuse the BOOP-14 onboarding core (no fork); DELETE removes the allowlist row audited as `repo.remove` (cluster cleanup is the offboard path's job).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Tenant members (BOOP-41)        | GET/POST       | `/api/tenants/{id}/members`, `PATCH/DELETE .../members/{userID}`                                                                                                                                                                                                                                                                                                                           | Tenant-admin gated. Invite resolves the GitHub login through the tenant's App installation. The last-admin guard lives in the store (`store.ErrLastAdmin` → 409).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Admin (BOOP-25/BOOP-32)         | GET            | `/api/admin/metrics[/series                                                                                                                                                                                                                                                                                                                                                                | /by-tenant]`, `/api/admin/audit`, `/api/admin/billing`, `/api/admin/tenants`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Platform-admin gated (275: KPI block, time series, by-tenant leaderboard, bulk audit read, billing overview w/ stubbed Stripe, filtered tenant list). |
| Admin config override (BOOP-32) | GET/PATCH      | `/api/admin/tenants/{id}/config[/{field}]`                                                                                                                                                                                                                                                                                                                                                 | Platform-admin gated. Same shapes as the tenant-side config API; the PATCH writes a distinct `admin.config.<field>.override` audit row carrying `override_reason`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Admin tenant pause (BOOP-32)    | POST           | `/api/admin/tenants/{id}/{pause,resume}`                                                                                                                                                                                                                                                                                                                                                   | Platform-admin gated; audited as `tenant.pause` / `tenant.resume`. A tenant pause acks the WEBHOOK path with the rate_limited class (`status: tenant_paused`; when the pause lookup itself cannot run — a store outage — the ack is `pause_unverified` with a detail naming the outage, refusing fail-closed); an installation mute stays `ignored`. Resume provisions every repo whose `onboarding_state` is not `ready` before clearing the flag (BOOP-114) — for an already-live tenant that is a no-op. The provisioning pass holds the connection up to `activationTimeout` (60s); a proxy timeout in between aborts the request but leaves the tenant paused, and the retry is idempotent (review of #377 O1 — async return tracked as BOOP-119). |
| Settings (BOOP-44 / BOOP-354)   | GET/PUT/DELETE | `/api/admin/settings/flags[/{tenantId}/{flagKey}]`, `/api/admin/settings/admins[/{sub}]`, `/api/admin/settings/secret-rotation`                                                                                                                                                                                                                                                            | Platform-admin gated. Flags list (all rows + the runner's `known_keys`) + upsert + delete (audited `flag.update` / `flag.delete`; submitJob resolves the enabled rows into the runner's `BOOP_FEATURE_FLAGS_JSON`). A PUT body `repo_full_name` (owner/name, validated against `tenant_repos`) writes a repo override; a DELETE `?repo_full_name=` removes it. A repo row **overrides** the tenant-wide row for that repo — including `enabled=false`, which suppresses a tenant-wide on; deleting it falls back to the tenant row. Admins = the `platform_admins` managed surface (audited `admin.grant` / `admin.revoke`). Secret-rotation reports fingerprints only (never secret bytes).                                                            |
| Model mix (BOOP-44)             | GET            | `/api/admin/metrics/models?from&to`                                                                                                                                                                                                                                                                                                                                                        | Per-model runs + cost aggregation (default window 30d); feeds the metrics page's mix bars.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Admin runs (BOOP-132)           | GET            | `/api/admin/runs`, `/api/admin/runs/{id}`                                                                                                                                                                                                                                                                                                                                                  | Platform-admin gated. The cross-tenant runs list (same query grammar as the tenant list + `?tenant=`) and the run-detail aggregation: run (including `facet`, defaulting to `review`, BOOP-548) + telemetry + stage waterfall + per-skill telemetry + artifacts + lineage + the `run_stats` block (BOOP-134). What the removed Go dashboard rendered, as JSON.                                                                                                                                                                                                                                                                                                                                                                                          |
| Admin run logs (BOOP-137)       | GET            | `/api/admin/runs/{id}/logs`                                                                                                                                                                                                                                                                                                                                                                | Platform-admin gated. Presigned GET (5-min TTL) for the persisted `logs` artifact (BOOP-136). 404 when the run is unknown or has no uploaded log; 409 `{reason: run_still_running}` while it is in flight. The console reads the same-origin byte route below, not this URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Admin run log bytes             | GET            | `/api/admin/runs/{id}/logs/raw`                                                                                                                                                                                                                                                                                                                                                            | Platform-admin gated. The persisted log's bytes, streamed same-origin, so the admin console's in-browser terminal can read them: the presigned URL above is cross-origin and RustFS serves no CORS headers, so the browser-side fetch of it always failed. Registered **without** `enforceJSONAccept`. 404 for an unknown run or no uploaded log; 409 `{reason: run_still_running}` while the run is in flight.                                                                                                                                                                                                                                                                                                                                         |
| Admin artifact bytes            | GET            | `/api/admin/runs/{id}/artifacts/{artifactId}/raw`                                                                                                                                                                                                                                                                                                                                          | Platform-admin gated. One artifact's bytes, streamed same-origin, for the run-detail file viewer and its downloads (artifact ids ride the run-detail aggregation). Registered **without** `enforceJSONAccept`. 400 for a non-integer artifact id; 404 for an unknown run, an unknown artifact id, or an artifact whose PUT never finished.                                                                                                                                                                                                                                                                                                                                                                                                              |
| Admin live log (BOOP-138)       | GET            | `/api/admin/runs/{id}/logs/stream`                                                                                                                                                                                                                                                                                                                                                         | Platform-admin gated. SSE relay of the running Job's container log (`follow`), keepalive comments, `event: end` with the fresh store status when the pod's log ends. Registered **without** `enforceJSONAccept` (the response is `text/event-stream`); the handler clears the server's 30s write deadline for the request (`http.ResponseController`); hard-capped at the run's Job deadline (30 min for a first review, 45 min for a re-review — `resolveJobDeadlineSecs`, BOOP-455).                                                                                                                                                                                                                                                                  |
| Admin system health (BOOP-140)  | GET            | `/api/admin/system/health`                                                                                                                                                                                                                                                                                                                                                                 | Platform-admin gated. Now / performance (7d+30d `percentile_cont` over `ended_at - started_at`, withheld under 10 completed samples) / analysis conditions (30d `run_stats` rollups) / fleet. The percentile source is the run clock, not `duration_ms` (never stamped on the runner path). The stuck definition is the reconciler's orphan grace.                                                                                                                                                                                                                                                                                                                                                                                                      |
| Admin rerun (BOOP-142)          | POST           | `/api/admin/runs/{id}/rerun`                                                                                                                                                                                                                                                                                                                                                               | Platform-admin gated. `{confirm: true, reason}` → 202 with the new run id; audited `rerun.create` with the admin sub as actor. The not-terminal 409 is JSON `{reason: run_not_terminal, status}` — the shape the sibling cancel/logs conflicts use. The GET preview lives at `/api/admin/runs/{id}/rerun-preview` (the CLI's preview-then-confirm flow reads it). The legacy `/api/runs/{id}/rerun[-preview]` URLs are aliases of the same handlers (BOOP-144).                                                                                                                                                                                                                                                                                         |
| Admin cancel (BOOP-143)         | POST           | `/api/admin/runs/{id}/cancel`                                                                                                                                                                                                                                                                                                                                                              | Platform-admin gated. `{confirm: true, reason}` → 202 `{run_id, requested_by}`; deletes the K8s Job, cancels the run's durable review workflow when the orchestrator is on (#1602: `dbos.CancelWorkflow` on the stored `runs.workflow_id`, falling back to `review:{run_id}` when the column is empty; best-effort on 202; a real cancel error skips the drain (#1660)), and records the cancel request — the RECONCILER transitions the run to `canceled` on its next tick (the handler never writes status). Audited `run.cancel`. 409 on a terminal run. A canceled run is cap-exempt and stays out of success-rate denominators (maintainer decision recorded in the ticket).                                                                       |

KPI-semantics note (so the admin UI never re-derives them): the
`mrr` figure in `GET /api/admin/metrics` is the plan ladder's list
price summed over **non-paused** tenants (`store.PlanSpecFor`,
Enterprise = 0 = custom pricing the receiver cannot know), and
`error_budget_pct` is remaining error budget against a **hard-coded
95% success SLO** over the same 30-day window as `success_rate`
(empty window = full budget; clamped at 0 when over budget). Both
live in `internal/store/admin.go`; change the numbers there, in one
place.
| Onboarding | POST | `/api/admin/tenants/{id}/repos` (BOOP-14) | BOOP-14 provisioning. Platform-admin gated (session + `platform_admin` claim, BOOP-75). |
| Onboarding | POST | `/api/internal/onboarding/{tenant}/{owner}/{name}/complete` | The init Job's completion callback. Per-Job token gated (BOOP-13) — machine caller, so it stays at `/api/internal/`. |
| Legacy reads | GET | `/api/reviews`, `/api/installations`, `/api/runs`, `/api/runs/{id}`, `/api/stats` | Data-layer reads (Accept: application/json enforced). **Platform-admin gated since BOOP-144** (session + `platform_admin` claim) — these URLs are aliases of the BOOP-132 admin surface's auth model. |
| Runner instrumentation | POST | `/api/runs/{id}/{telemetry,status,stages,heartbeat,lens_telemetry,findings,reactions,bot_findings}`, `/api/runs/{id}/stats` (BOOP-134: the end-of-run analysis-conditions report), `/api/runs/{id}/artifacts/{presign,index}`, `GET /api/runs/{id}/artifacts/presign-get` | Per-Job HMAC token (`X-BOOP-Runner-Token`). The stage POST also carries BOOP-372's `scope`, `status`, and `attempts`; the artifact index POST carries the `scope` and `stage` the artifact belongs to; the lens telemetry POST carries the `stage` each row belongs to. Every telemetry-class 4xx/5xx logs `telemetry ingestion rejected` with the run id, endpoint, status, reason, and a value-free payload shape (#1129). Bodies over 64 KiB are rejected as 413 with a reason naming the limit (#1677). |
| Freeze manifests and call ledgers (#1003) | POST | `/api/runs/{id}/manifests`, `/api/runs/{id}/model-calls`, `/api/runs/{id}/tool-calls` | Per-Job HMAC token. The manifest POST records one `input` or `configuration` manifest: its SHA-256, object key, size, entry count, and the runner's read-back `verified`/`missing` result. The ledgers store one row per model call (request/response digests and per-half missing flags) and per tool call (args/output digests and `missing_bytes`), keyed by `(run_id, call_id)` so a retry upserts. The three lists ride the run-detail aggregation; there is no separate read route. |
| Execution events | POST/GET | `/api/runs/{id}/events`, `/api/admin/runs/{id}/events`, `/api/tenants/{id}/runs/{runID}/events`, `/api/tenants/{id}/runs/{runID}/events/{spanID}/detail` | Runner writes use the per-Job token. Reads require platform-admin or tenant-member access, and tenant reads verify the run belongs to that tenant. Events contain bounded metadata and artifact identifiers, not prompt or tool contents. Reads use `after` and `limit` cursors. The tenant projection drops the artifact identifiers; the detail route resolves one span's allowlisted content. |
| Run lifecycle (#1056) | GET | `/api/admin/runs/{id}/lifecycle`, `/api/tenants/{id}/runs/{runID}/lifecycle` | Chronological lifecycle waypoints (`received`, `routed`, `enqueued`, `job_submitted`, `running`, `parked`, `completed`/`failed`/`canceled`) assembled from `runs`, `run_stages`, and matching `webhook_events` metadata. Admin reads require platform-admin session auth and include per-waypoint diagnostic `payload` objects; tenant reads require tenant-member session auth, fail closed with 404 on unknown or cross-tenant runs, and omit admin payloads. |
| Prior findings (BOOP-431, BOOP-439) | GET | `/api/runs/{id}/prior-findings` | Per-Job token gated. Returns the open PR-scoped findings with their identity and, when available, the verbatim `snippet` for re-anchoring; a separate `non_issues` array carries kind-stamped verified non-issues from the newest prior run. Rows without a snippet use the runner's line-only path; the legacy per-run fallback also has no snippet. Non-issues are prospective and subject to run retention. |
| Review attempt (#1005, #1006) | GET/POST | `/api/runs/{id}/attempts`, `/api/runs/{id}/attempts/{attempt}/status`, `/api/runs/{id}/attempts/{attempt}/findings`, `/api/runs/{id}/attempts/{attempt}/comparison` | The immutable review attempt. The acquisition takes `{input_digest?, configuration_digest, code_digest}` and answers `{run_id, attempt, status, input_digest, configuration_digest, code_digest, resumed}`. A running attempt whose digests match is resumed (`resumed: true`); a changed configuration or code digest (or a changed input digest once bound) marks the attempt `digest_mismatch` and answers **409** with the changed digests in `mismatch`, which is the runner's stop signal; a terminal attempt is followed by the next attempt number. `input_digest` is empty before the freeze boundary and bound by the freeze-time call. The status route takes `{"status": "passed"\|"failed"\|"digest_mismatch"}` and enforces the closed transitions (`running` → terminal only; 409 on anything else, 404 for an unknown attempt). A run the receiver has not persisted is **202**. The terminal run-status write finishes the running attempt, and a `digest_mismatch` attempt stays refused. #1006 adds lineage and retrieval: a new attempt names the source attempt and records its provider/model; `GET .../attempts` lists the lineage; `GET .../attempts/{attempt}/findings` returns that attempt's findings snapshot; `POST .../attempts/{attempt}/comparison` stores the runner's per-finding A/B report. All four are per-Job-token gated; the attempt list and reports also ride `GET /api/admin/runs/{id}`. |
| Durable stage state (BOOP-370) | GET/POST | `/api/runs/{id}/stage-state` | The durable workflow stage state (`run_stage_state`). Per-Job token gated. GET answers `{run_id, state: [{scope, stage, status, attempts}]}` — an empty `state` array is a real answer (a run whose first stage has not passed), never an error. POST takes `{passed: [...], sub: {macro: [...]}}` — the same shape the status marker carries — plus an optional `attempts` map keyed by `stage` for a macro stage and `macro/stage` for a sub-stage. The write is an upsert, not a replace: a stage the body does not mention keeps its stored row, and a stage the `attempts` map does not name keeps its stored count. A count for a stage that is not in the passed list is a stage that is still in flight: it becomes a `running` row, so the count is kept and the stage is not mistaken for a passed one. The optional `attempt` field names the review attempt the state came from and tags the appended stage event. A POST for a run the receiver has not persisted yet is **202**, so the runner retries on the next stage. |
| Tenant run (BOOP-375) | GET | `/api/tenants/{id}/runs/{runID}` | The member-facing run projection. It carries the run's **stages** as well as the spend numbers, so the tenant console draws the same stage list the admin console does (the same component renders it on both surfaces). The stages are the same rows the admin's `GET /api/admin/runs/{id}` returns: the scope, the outcome, and the attempt count included. BOOP-413: the runs **list** (`GET /api/tenants/{id}/runs`) carries the same stage rows per run — one batched read for the page, not a per-run query — where it used to ship an empty list. |
| Repo learnings (BOOP-299) | GET/POST | `/api/runs/{id}/learnings` | The repo-scoped knowledge document (`repo_learnings`). One path, two methods — unlike `prior-findings` / `prior_findings` there is no underscore trap here. The `(tenant, owner, repo)` key is derived from the **run row**, not the body: the runner has no tenant id to send, and the job token already proves which run is speaking. GET 404s when the repo has no document yet (the normal state of a repo's first review). POST takes `{body, base_revision}`; an unknown field is 400, a body over 1 MiB is **413** (not "bad json" — it is well-formed), and a stale `base_revision` is 409 so a concurrent run's curation wins rather than being overwritten. An empty `body` is a legitimate write. |
| Addressed signal (BOOP-318) | GET | `/api/runs/{id}/addressed-signal` | The tenant's repeatedly-ignored finding types, derived from the run row's tenant and the `pr_findings` counters. `{"suppressed":[{lens,addressed,ignored,suppressed}]}`; empty for a legacy run with no tenant. Job-token gated. The aggregate excludes hard categories and `blocking` severity, requires at least three ignores, and is scoped to one tenant. |
| Mined rules (BOOP-324) | GET/POST | `/api/runs/{id}/mined-rules` | Rules mined from applied fixes (`mined_rules`). Per-Job token gated. GET takes `?approved=true|false` and answers with a **bare JSON array** — not an object envelope; the runner's reader checks for that shape, and an envelope mismatch reads as "no rules" on a 200 that carries them. POST creates a **candidate** (`approved=false`): approval is a human decision, so the runner never writes an approved rule. Takes `{rule_body, source_prs, confidence}`; `source_prs` is a JSONB array. The admin approval and delete live at `/api/admin/tenants/{tenantId}/mined-rules/{id}[/approve]`, platform-admin gated. |
| Relevance provenance (BOOP-325) | GET/POST | `/api/runs/{id}/relevance-provenance` | The team's prior verdict on a semantically identical finding (`relevance_provenance`). Per-Job token gated. GET takes `?finding_key=` and 404s when the team has never decided on that finding. POST takes `{finding_key, verdict, finding_facts}` — `finding_facts` is a JSON **object** (the column is JSONB), not a JSON-encoded string. The key is semantic (`lens \| path \| normalized title`, `k3:` prefix), not the runner's per-run finding id: keying on the id would let run two overwrite run one's row. The admin reads live at `/api/admin/tenants/{tenantId}/relevance-provenance[/{findingKey}]`, platform-admin gated. |
| Risk areas (BOOP-326) | GET/POST | `/api/runs/{id}/risk-areas`, `/api/runs/{id}/risk-areas/repo`, `/api/runs/{id}/risk-areas/tenant`, `/api/runs/{id}/risk-areas/find` | Code locations where bugs were fixed (`risk_areas`). Per-Job token gated. POST creates a risk area; the three GETs answer with a **bare JSON array**. `find` takes `?owner=&repo=&path=&line_start=&line_end=` and returns the areas whose range **overlaps** the given range — overlap, not path equality, so an area at lines 10-14 does not fire for an edit at line 200 of the same file. `bug_kind` and `severity_at_fix` are closed vocabularies enforced by CHECK constraints. The admin reads live at `/api/admin/tenants/{tenantId}/risk-areas/{repo,tenant,find}`, platform-admin gated. |
| Runner instrumentation | GET/POST | `/api/runs/{id}/rerun-preview` (GET), `/api/runs/{id}/rerun` (POST) | Re-run lineage. **Platform-admin gated since BOOP-144** (session + `platform_admin` claim); both URLs are aliases of `/api/admin/runs/{id}/rerun[-preview]`. The legacy aliases keep the plain-text not-terminal 409 (the wire shape callers built against); the admin pair speaks the JSON `{reason, status}` conflict. The legacy `RUNNER_TOKEN` gate is gone. |
| Re-run retrigger (BOOP-368, BOOP-369) | POST | `/api/runs/{id}/rerun` with `{confirm, reason, stage, scope}` | The retrigger: the stage to run again, and the scope it lives in (empty for a macro stage, the macro stage's id for a sub-stage). A re-run with a stage re-runs that stage and every stage after it; a re-run without one keeps the behavior it had. The receiver does **not** know the runner's stage list, so the name rides through untouched — the runner owns the vocabulary. A stage or a scope the runner does not know **fails the run** with that name in the reason: reading the request as "no retrigger" would resume the run instead of saying what was wrong. A re-run **with** a stage inherits the prior run's passed list, so the stages before the retrigger point stay passed and the cascade has a baseline; a re-run **without** one is a fresh review and inherits nothing — the runner reads the new run's own state on start, and a prior run's passed stage would make it refuse to review. The attempt counts are not copied: the budget is per stage and per run, so the new run starts with a fresh budget. A `scope` without a `stage` names nothing and is a **400**. |
| Tenant review context | GET | `/api/tenants/{id}/review-context` | Member gated; optional `?owner=<owner>&repo=<repo>` query params. Returns resolved non-secret review context for local CLI reviews (`persona_*`, `skills_*`, `custom_skills_json`, `packet_set_json`, `models_json`, `model_routing_json`, `pr_type_experts_json`, `feature_flags_json`, `approved_mined_rules`, and optional `repo_learnings`). Reuses the same resolvers as `submitIntent` and never exposes secrets, BYOK keys, tokens, or DSNs. |
| Agent fix prompt (BOOP-481) | GET | `/api/tenants/{id}/runs/{runID}/fix-prompt`, `/api/tenants/{id}/prs/{owner}/{repo}/{number}/fix-prompt` | Member gated; the run scopes via `assertRunInTenant`, the PR via the detail view's tenant-keyed `GetPR` (cross-tenant ids are 404, never 403). Renders a concise coding-agent prompt (`fix_prompt.go`, one pure renderer for both scopes): a compact header (scope, head SHA, verdict, filter, coverage), the `pr_summaries` narrative when present, findings ordered blocking → follow-up → optional → info with compact per-finding details, and short instructions to verify, fix or skip, and report each finding id. Untrusted text uses `wrapUntrusted` — one marker pair shared by every block, chosen so no dynamic string the prompt carries can contain it; the data-not-instructions text stays byte-identical to `apps/runner/src/lib/prompt_parts.ts`. Run scope reads the per-run `findings` table with `?include=actionable\|posted\|all` (default **actionable**: survived the kill filter and the validator, whether or not posted inline; `all` keeps the rejected rows, each labeled with its drop reason, in a trailing context-only section). Verified non-issue rows (`kind=non-issue`) are not findings and never render on either scope. PR scope reads `pr_findings` (BOOP-301 stores the snippets there) with `?state=open\|resolved\|not-verifiable\|all` (default **open**) and `?severity=` a comma-separated subset of `blocking,follow-up,optional,info` (default every severity; the echo comes back in canonical order) — both filters apply in the query, and the fetch carries at most the 200 newest-seen matching rows: `truncated` is true when the PR has more matching findings than the prompt names. Unknown filter values are 400s naming the field (`{field, message}`, BOOP-76). The response echoes the applied filter and coverage counts (`counts.total/included/excluded` against the scope's full row set) and carries the rendered prompt as `prompt`; the `boop` CLI's `runs prompt` / `prs prompt` print that text bare. |

Note: the `/api/admin/` prefix spans one auth model —
`/api/admin/tenants/{id}/repos` moved onto the same
session + platform-admin gate as `/api/admin/metrics` in
BOOP-75 (its callers were operator-driven; the per-Job
token there was a second, incompatible gate on the same
prefix). The machine-called completion callback keeps its
per-Job token and sits at `/api/internal/`, outside the
prefix.

See [BOOP-22](#webhook-routing-slug--legacy-boop-240) and
[BOOP-24](#session-auth-boop-250) below for the routing and identity
layers.

The OpenAPI 3.1 spec for the tenant + admin surface is
`apps/api/openapi.yaml` (BOOP-33): it is regenerated into
`internal/api/types.gen.go` via `make api-gen` and served with a
drift-check + `redocly lint` CI job (`.github/workflows/api-drift.yaml`).
See `apps/api/README.md`.

Ack body shape (always JSON, status 202):

```json
{
  "status": "accepted",
  "detail": "boop-review-foo-bar-a1b2c3d5e",
  "delivery": "<X-GitHub-Delivery>",
  "ts": "2026-07-29T12:34:56Z"
}
```

`status` is one of: `accepted`, `duplicate`, `ignored`, or a
rate-limit reason (`tenant_paused` / `pause_unverified` /
`monthly_budget` — the pause gate refuses a store outage it cannot
verify, fail-closed; the budget gate is BOOP-30's own check). The
`X-GitHub-Delivery` ID is logged for every event so GitHub's redelivery
tool can be cross-referenced.

### `/api/reviews`

Read-only snapshot of review Jobs for UIs and ad-hoc inspection.
Lists Jobs in `TARGET_NAMESPACE` with label `app=boop`, groups them by
state, and returns the result as JSON. The K8s API call is filtered
server-side via `LabelSelector=app=boop`, so non-boop Jobs in the
namespace do not pay a serialization cost.

Bucketing rules:

- `active` — `Status.Active > 0`, or has `StartTime` and no
  `CompletionTime` and no `Failed` condition. Includes the moment
  between backoffLimit-exceeded and the Failed condition being written.
- `recent` — `Status.Succeeded > 0` and `CompletionTime` within the
  last 24h.
- `failed` — has a `Failed` condition, or `Status.Failed > 0`, and the
  run started within the last 7d. Older failures age out so the
  list stays focused.

Each list is sorted newest-first by `startTime`. A Job appears in
exactly one bucket.

Response shape:

```json
{
  "active": [
    {
      "name": "boop-qubitquilt-boop-2-b147629",
      "namespace": "dev-tools",
      "owner": "qubitquilt",
      "repo": "boop",
      "pr": 2,
      "commit": "b147629deadbeefcafebabe...",
      "baseRef": "main",
      "startTime": "2026-07-29T11:54:00Z",
      "status": "Running",
      "active": 1,
      "succeeded": 0,
      "failed": 0
    }
  ],
  "recent": [/* same shape, status "Complete" */],
  "failed": [/* same shape, status "Failed", duration set */]
}
```

The endpoint used to be unauthenticated ("open within the
cluster"). Since BOOP-144 it is platform-admin gated — session +
`platform_admin` claim — like every other cross-tenant read; the
proxy in front no longer changes the answer. It reveals Job
metadata only — no PR content, no secrets.

## Data layer

The receiver persists every review (and the LLM telemetry that came
with it) to a Postgres database (BOOP-47). The database is the
source of truth for everything `/api/reviews` cannot show: runs
older than the K8s Job TTL, per-model cost breakdowns, the list of
repos the App is installed on, and the stats aggregations.

### Storage

Postgres 16, reached through `BOOP_DATABASE_URL` (the DSN rides the
`boop-db-url` key in `boop-secrets`; the in-cluster option is the
`chart/boop-db` chart). The driver is `pgx/v5` behind the stdlib
`database/sql` bridge; the pool caps at 10 conns / 2 idle / 30m
lifetime. The schema migrates on boot: the runner records each
applied version in `schema_migrations` and takes a
`pg_advisory_xact_lock` so two receivers racing at startup
serialize. The session timezone is pinned to UTC so timestamptz
reads render the RFC3339 text the scan layer parses. JSON document
columns (`tenant_config.*`, `review_feedback.finding_pks`) are
JSONB with GIN indexes; `jsonb_merge_patch` (RFC 7396, defined in
migration v12) keeps the config merge semantics SQLite's
`json_patch` provided.

Schema v16 (auto-migrated on open). 19 tables:

| Table                      | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`                     | One row per review. Owner, repo, PR number, head SHA, status, timing, error, failure_class. `ended_at` is stamped by the receiver when a terminal status lands — the runner posts no `ended_at`, so without this stamp a runner-finalised run reads as "not ended".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `telemetry`                | Token usage (input/output/reasoning/cache.read/cache.write) + cost in USD, written by the runner's POST at the end.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `installations`            | The GitHub App installation list, refreshed by a background poller.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `run_stages`               | Per-stage waterfall rows, receiver-stamped. BOOP-372 makes a stage an observable entity: the row carries the stage's scope (empty for a macro stage, the macro stage for a sub-stage), its outcome (`running`, `passed`, `failed`, `retrying`), and the attempt count it spent. The unique key is (run, scope, stage). This is the observable record — what happened; `run_stage_state` below is the state machine's own record of what it decided. The attempt count is filled in by BOOP-373, which is where the runner starts tracking it; until then the column reads 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run_events`               | Append-only, metadata-only execution transitions. Per-run sequence numbers support cursor reads; event IDs make retries idempotent. Rows are deleted with their run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `run_stage_artifacts`      | BOOP-372: the artifact links per stage. One row per (run, scope, stage, kind, s3 key) saying which stage produced which artifact. The objects stay in the bucket and the rows stay in the `artifacts` table; this table is the index from a stage to what it produced.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `run_attempts`             | #1005: the immutable review attempt. One row per (run, attempt) pinning the `input_digest`, `configuration_digest` and `code_digest` a pipeline execution may resume. Rows are append-only: an attempt is never re-bound to different digests. `status` is `running`, `passed`, `failed`, or `digest_mismatch`; a terminal status never moves again, and a refused attempt stays refused. The runner acquires the newest attempt before its first stage and binds the input digest at the freeze boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `run_attempt_findings`     | #1006: an immutable snapshot of a finished attempt's findings. The per-run `findings` table is replaced by each execution, so the snapshot keeps the source half of a comparison available after the target attempt posts. Primary key `(run_id, attempt, id)`, cascading from `run_attempts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `run_attempt_comparisons`  | #1006: the runner's live A/B report per target attempt, as JSONB. It carries both attempts' input/configuration/code digests, provider/model values, and the per-finding differences. Primary key `(run_id, target_attempt)`, cascading from `run_attempts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run_stage_events`         | #1005: the append-only stage-event stream. Every status change and every spent attempt a stage reports is appended with the `attempt` that produced it and a caller-supplied `event_id`, so an at-least-once retry is idempotent. `run_stage_state` below is its projection: a terminal outcome is never erased by a later `running` event and a stage's attempt count never goes backwards. An event that changes neither is not appended.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `run_stage_state`          | BOOP-370: the durable workflow stage state. One row per (run, scope, stage) recording the stage's outcome and the retry budget it has spent. `scope` is empty for a macro stage and names the macro stage for a sub-stage, so the row shape maps one-to-one onto the status marker's `{passed, sub}` shape. `status` is `passed`, `failed`, or `running` — the last one carries the attempt count of a stage that has not passed yet, which is the retry budget a pod death must not reset. The source of truth the runner reads back on resume; the GitHub status comment keeps the same state as a user-visible mirror. Since #1005 this table is the projection of `run_stage_events` rather than a second truth written beside it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `refunds`                  | Cost rollback records for failed billed runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `lens_telemetry`           | Per-lens rows (the "lens is the row grain" rule). The runner posts the run's whole batch in one request; the receiver replaces the run's rows on every delivery, so a split batch would leave only the last standing. Batch rows upsert on `(run_id, lens, stage)` (`ON CONFLICT ... DO UPDATE`), so two rows with the same lens and stage — e.g. repeated `decisions:<name>` rows carrying no stage — cannot hit SQLSTATE 23505 and turn the POST into a 500 (#1129). On conflict, cost, all five token counts, and `step_count` sum so per-lens totals reconcile with aggregate telemetry; `model`, `provider`, and `recorded_at` take the latest non-empty value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `audit_events`             | BOOP-25/QUB-113 audit ledger (HMAC pass/fail, admin actions, reruns).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `findings`                 | Per-finding telemetry for precision@k. BOOP-317 carries the adversary pass's verdict and reason (`adversary_verdict` / `adversary_reason`) when the second opinion dropped or downgraded a finding.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `reactions`                | Per-finding author reactions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `bot_findings`             | Other bots' findings for the cross-bot reconcile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tenant_memberships`       | (tenant, GitHub user, role) rows backing the RBAC middleware.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tenant_dashboard_tokens`  | Legacy token rows (BOOP-11; table kept, no live writer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tenants`                  | Tenant rows: plan, KMS-encrypted webhook secret, priority class, quotas, pause flag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tenant_repos`             | Onboarded repos: PVC/Lease names, onboarding_state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `artifacts`                | BOOP-18 artifact index (kind, key, size, digest, uploaded). The row itself carries no stage columns: the read side (`ListArtifacts`) joins the first `run_stage_artifacts` link keyed on (run, kind, s3 key) and reads the stage — and, since BOOP-413, its scope — off the link, so the wire shape carries both halves of the timeline's (scope, stage) key. The retention window lives in `blob_retention`, not here; #1007 keeps the two separate because the ledger must outlive the run row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `blob_retention`           | #1007 blob-retention ledger: one row per indexed object (tenant, run, kind, key, digest, size, retain-until, state). No FK to `runs`, so the sweep can outlive run pruning. A deleted object becomes a tombstone (`state = tombstoned`, `deleted_at`); tombstones are purged on the run-retention window. `delete_attempts`/`last_attempt_at` order retries so a failing row cannot starve the due queue. No digest index and no dedupe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `run_input_manifests`      | #1003: one row per (run, kind) for the canonical input and resolved-configuration manifests. Carries the SHA-256, content-addressed object key, size, entry count, and the read-back result. `blob_missing` is the explicit failed-recording signal; a missing row is not the same as a failed verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run_model_calls`          | #1003: the model-call ledger. One row per (run, call_id) with stage/scope, model, request/response filenames and digests, and per-half missing-byte flags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `run_tool_calls`           | #1003: the tool-call ledger. One row per (run, call_id) with stage/scope, tool, output filename, args/output digests, `missing_bytes`, and exit code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tenant_config`            | BOOP-30 per-tenant review config (persona, models, resources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `review_feedback`          | Author feedback rows (BOOP-31).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `prs`                      | BOOP-29 PR feed; one row per PR per tenant. Promoted from `tracked_prs` and widened by BOOP-119 (migration v28). BOOP-121 links every run to it (`runs_pr_fkey`, NOT VALID — the legacy NULL-tenant tail is exempt by MATCH SIMPLE and covered by the retention repair pass).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pr_findings`              | BOOP-120 PR-scoped findings (one row per PR + fingerprint) that survive run retention. State open/resolved/not-verifiable; the fingerprint is the v1 candidate key, BOOP-123's classifier moves state. BOOP-301 adds `finding_key` (`k2:` + sha256 of lens, path, normalized snippet): a finding that moved down a file keeps one row. BOOP-431 stores the verbatim `snippet` separately; existing rows remain NULL until a live report supplies one. The snippet follows the row's `finding_key` identity: a matching report refreshes it, a report without one — or a whitespace-only one, which normalizes to empty — preserves it, and a reworded re-report that collides on the v1 fingerprint keeps the stored anchor. Rows without a snippet omit the wire field. The findings POST seeds posted rows live; a v1 conflict backfills the key lazily. BOOP-437 closes the thread loop: the runner stamps each inlined finding with its GitHub review-comment id (`posted_comment_id` — the created REST id, or the existing comment's id when the inline was dedup-skipped), the receiver joins it against the GraphQL thread listing's `databaseId` (`github.GraphQL`'s `ListReviewThreads`) and caches `github_thread_node_id` on the row, and a later run's fixed verdict resolves that thread, stamping `github_resolved_at`. A batch without `posted_comment_id` maps nothing (the mapping returns before the GraphQL query); re-seeding a row never clears the thread bookkeeping. |
| `pr_summaries`             | BOOP-120 PR-scoped structured summaries (PK run_id) that survive run retention.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tenant_secrets`           | BOOP-40 per-tenant secrets (kind + KMS-encrypted blob + fingerprint + rotation stamps). `openrouter` first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tenant_provider_profiles` | Tenant-owned provider profiles: `(tenant_id, slot)` with `review` + optional `classification`, provider/model/base URL/protocol, and a KMS-sealed key + fingerprint. One row per slot; a missing classification row means Decisions are off. Rows are stored but not yet read by job submission, so the slots are inert until that consumer lands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `profiles`                 | BOOP-538/BOOP-565 runner profiles: one row per runner type (`review` and `review-autofix`), carrying the token permissions, the repository scope, the enabled tool set, the engine, the Job deadline and the resource class. The receiver resolves one per Job and refuses an unknown name at resolution, before a Job is built.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Endpoints

`/api/installations`, `/api/runs`, and `/api/stats` are read-only
and share the same auth story as `/api/reviews` (intended for
in-cluster use; front with auth at the Ingress). The runner
instrumentation POSTs require the `X-BOOP-Runner-Token` header —
a per-Job HMAC token minted from `BOOP_JOB_TOKEN_SECRET` and
scoped to the Job name plus an expiry (deadline + grace;
`jobtoken.go mintJobToken`). The legacy `RUNNER_TOKEN` is
gone (BOOP-144 removed the env read): rerun and the five
legacy reads sit behind `RequireSession` +
`RequirePlatformAdmin`, and the legacy URLs are aliases of
the admin surface. The Go dashboard and
its `BOOP_DASHBOARD_TOKEN` receiver env are gone — the old
dashboard* file names in `internal/webhook/` are now
`jobtoken.go` / `runs_get.go` / `runs_post.go` / `loops.go`.

| Endpoint                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/installations`        | One row per App installation: `id`, `account_login`, `account_type`, `repository_selection`, `installed_at`. Cached for 5 min; refreshed by a background poller so the GET is a cheap table read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/runs`                 | Paginated list of runs. Query string: `owner`, `repo`, `status`, `installation`, `from` (RFC3339), `to` (RFC3339), `cursor`, `limit` (clamped 1..200). Newest-first by `COALESCE(started_at, enqueued_at)` so a queued run stays in view. Each row carries its telemetry (if recorded) inline so the runs page is a single fetch.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/runs/{id}`            | Single run by id. Returns the same `RunWithTelemetry` shape as each row in the list endpoint. 404 if the run does not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/stats`                | Aggregations: `summary` (totals + p50/p95 duration + unique repos/installs), `buckets` (time series, day/hour/week), `by_repo` (leaderboard, top 50 by run count), `by_model` (cost + token breakdown). Query: `from`, `to`, `bucket`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/runs/{id}/telemetry` | Body: `{model, provider, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd, step_count}`. Idempotent (REPLACE on conflict). 400 with `model is required` when `model` is empty (the accept-vs-reject policy for degraded runs remains a maintainer decision). Every telemetry-class 4xx/5xx logs `telemetry ingestion rejected` with the run id, endpoint, status, reason, and payload shape (`decoded`, `model_empty`, `has_error`, `lens_rows`, `empty_lenses`, `empty_models`, `stage_empty`), never payload values (#1129). All five runner telemetry decode branches cap bodies at 64 KiB and reject oversize bodies as 413 with a reason naming the limit, not 400 `bad json` (#1677). |
| `POST /api/runs/{id}/status`    | Body: `{stage: "running" \| "succeeded" \| "done" \| "failed", ended_at?, duration_ms?, error?, latest_head_sha?}`. 202 (not 404) if the run does not exist yet — the runner will retry on the next stage transition. `latest_head_sha` is the BOOP-303 mid-run signal: on a terminal stage it records one coalesced follow-up when the PR head moved after checkout.                                                                                                                                                                                                                                                                                                                                                                     |

The data layer is enabled when `DB_PATH` is set and the file
opens cleanly. When disabled, the new endpoints return 503; the
webhook path and `/api/reviews` are unaffected.

### Coalesced mid-run pushes (BOOP-303)

`pr_pending_reviews` holds one row per PR: the newest head SHA that
arrived while a review was in flight. A plain `synchronize` with no
active Job is acked `ignored` — a push does not start a review, and the
author uses `@BoopPr review` to trigger one. With an active Job the push
records the new head and acks `accepted` (`coalesced`) instead of being
dropped. The runner's terminal status can add the same signal through
`latest_head_sha`, so a missed webhook or a push after the receiver's
active check is still covered; the signal writes only over an absent
row or one still holding the run's own checkout SHA, so it cannot move
the row backwards over a push recorded after the runner's head read.

The terminal path — `RecordStatus` and the K8s reconciler — calls
`dispatchPendingReview` once per tick. It is idempotent: it skips when
the pending SHA is the run's own head, when a Job for that SHA is
already active or succeeded, and its delete is guarded on the SHA it
read so a newer push survives. The reconciler also defers the dispatch
while a newer review for the same PR is in flight — that run's own
terminal transition owns it, so the one-follow-up contract does not
rest on the per-repo Lease alone. A refused policy (allowlist, tenant
mismatch) drops the row with a warning; a rate-limited submit keeps it
for a later tick. Delivery-ID dedup is untouched — the follow-up is a
new Job, not a replay.

### Lease contention queue

The same `pr_pending_reviews` table doubles as the interim durable
queue for Lease-contended submissions. When `submitJobCore` cannot
acquire the repo Lease within the webhook context and the submission
is a normal `pull_request` review, it parks one row (newest head per
PR), writes the `runs` row as `pending`, and returns `outcomeQueued`.

Only a busy Lease is queued. The acquire wraps every "another holder
has this Lease" error in the `errLeaseHeld` sentinel, and the submit
path queues on that sentinel alone. A Lease API failure is not
contention: nothing holds the repo, so no terminal Job will ever
release the Lease and a parked row would never drain. That failure
stays a 500 so GitHub retries, and the review is not lost.
`writeAck` answers HTTP 202 with `status: "queued"`, so GitHub stops
redelivering and the old 500 + redelivery backlog is gone. A queued
submission runs no user-visible side effects (no reaction). The run
row flips to `running` only after the Job is admitted, so a blocked
delivery no longer leaves a phantom `running` row.

The reconciler's terminal-Job pass calls `drainQueuedReviewForRepo`
for a repo once every terminal Lease release, but only when no Job
for that repo is active. The drain skips the terminal Job's own PR
(the BOOP-303 coalesced-head dispatch owns that head), reads each
queued PR's current head from GitHub, and submits at most one review
per tick, oldest `requested_at` first. A failed head read fails
closed and keeps the row; an accepted or duplicate submit clears the
row with the original queued SHA as the guard. A contention race
inside the submit re-parks the head, a rate-limit keeps it for a
later tick, and a policy refusal drops it with a warning. Explicit
re-reviews (`@BoopPr review`, the on-demand POST) and dashboard
retries are deliberately not queued — their `-r{N}` name and
parent-run identity cannot be reconstructed from a PR-keyed row, so
they keep the old 500 + GitHub-redelivery path.

When `BOOP_ORCHESTRATOR_DBOS=1`, per-repo concurrency is bounded by the
durable partitioned DBOS queue (`workflow.ReviewQueue`, partition key
`{tenant_id}/{owner}/{repo}`): concurrency 1 in shared mode, matching
the per-repo Lease, and `workflow.ReviewPartitionConcurrency` (10) in
isolated mode. All six ingress paths ack HTTP `202` after enqueuing the
workflow rather than contending on the Lease inside the HTTP request.
The reconciler does not drain `pr_pending_reviews` into new Jobs while
`BOOP_ORCHESTRATOR_DBOS=1`
(see [The durable orchestrator](#the-durable-orchestrator-boop-523boop-530)
below).

### The isolated mode and the per-tenant concurrency budget

`BOOP_REPO_MODE` picks how a review obtains its working tree.
`shared` (the default) checks out into the tenant PVC's shared
directory and takes the per-repo Lease, so a tenant runs one review of
a repository at a time. `isolated` gives each review its own directory
on its own emptyDir and borrows objects from a git cache on the PVC
(`BOOP_TENANT_CACHE_DIR`), so nothing two reviews of one repository
shares — and the review path therefore takes **no Lease**: the submit
path clears the intent's Lease name, and a submission for a repository
whose Lease another holder has starts the review instead of parking
it. `apps/receiver/internal/webhook/repo_mode.go` is the canonical
statement of the mode; this section restates it.

The deployed `boop-config` sets `BOOP_REPO_MODE=isolated`
(`apps/k8s/base/config.yaml`), so up to ten reviews of one repository
can run at once, bounded further by each tenant's concurrency budget.
The code default remains `shared` for a receiver that has never heard
of the flag; an operator who needs the legacy shared working tree
flips the ConfigMap key. In the isolated mode the per-repo Lease leaves
the review path entirely, and the tenant's **concurrency budget**
becomes the admission control. `tenants.max_concurrent_reviews` is how many
reviews a tenant may have in flight at once; 0 reads as the plan's
default (free 1, team 3, business 6, enterprise 12). A submission
that would exceed the budget is parked in the same
`pr_pending_reviews` table and acknowledged HTTP 202 `queued`.

The budget check and the run row's write are one transaction under a
per-tenant advisory lock, so two submissions arriving together cannot
both take the last free slot: the second waits for the first to
commit and then sees the row the first wrote. The count covers
`pending` and `running` rows, because a pending row is the
reservation — the submit path writes it before it creates the Job.
The budget is resolved **inside** that transaction, not by the
caller: resolving it outside meant the number could be read a moment
before the transaction that relies on it began, so a read failure in
between silently turned a bounded tenant into an unbounded one.

A `pending` row is a reservation only while it is fresh. The
retention tick terminalizes `pending` rows untouched for 48
hours as `failed` with a stale-run error
(`ReapStalePendingRuns`, #1717), age measured from `updated_at`
so a re-activated row is judged by its current state rather
than its first attempt. `queued` and `parked` rows are not
reaped: they hold no budget slot, and their lifecycles belong
to the workflow queue and the pending-review park, which may
legitimately wait longer. A cancel-requested row is left to
the reconciler's cancel transition.

The drain is tenant-scoped, not repo-scoped: a tenant's work waits
for a tenant's slot, not for one repository's Lease. The reconciler
wakes the tenants that have work queued — a tenant blocked by its
budget has no live Job of its own, so nothing else would ever wake
it — and starts one queued review for each tenant with a free slot. A
tenant whose run just terminated is in that set too: it has queued
work precisely because it was busy.

The tenants are drained in a stable order, and the order **rotates**
from one tick to the next: a stable order alone made the starvation
deterministic, because the tenant at the back of the order was the
same one every tick and, under load, waited for ever. With the
rotation every tenant is first once.

A queued pull request whose head cannot be read does not hold up the
ones behind it: the drain skips it, keeps the row, and tries the
next. A head that can never be read — a deleted pull request, a
revoked installation — would otherwise sit at the front of the queue
and starve everything behind it.

The skipping has a cost, because those reads are remote and serial:
a queue of unreadable heads would cost one read per head per tick.
So the reads are bounded three times over. One head read gets three
seconds, one tenant's whole drain gets five, and the drain as a
whole gets twenty of the reconciler's thirty second tick. The walk
stops when the tenant's budget is spent, so a tenant with a queue of
dead heads cannot spend the reconciler's tick — which every other
tenant's drain shares — and every later tenant's drain still runs
against a live context.

A head GitHub answers 404 for is gone: the pull request is no longer
visible to the installation and can never be reviewed, so its queued
row is dropped. A row that stayed would sit at the front of the queue
for ever — the walk skips it, but it is re-read every tick, and a
growing dead prefix spends the tenant's drain budget before the walk
reaches the live rows behind it. A read that fails any other way (a
network failure, a rate limit) says nothing about the pull request,
so its row survives for the next tick.

A tenant with no limit still has a queue to walk. A row parked under
a finite limit stays queued after the column is raised to unlimited,
and nothing else revisits a queued row whose coordinate is gone, so
the drain starts one review from it — exactly as it does under a
limit.

The time budgets bound the walk's CLOCK, not its CALL COUNT: a queue
of heads that fail fast would be walked in full on every tick, and
every one of those reads spends the installation's rate budget
against an API that is already refusing it. So the tenant drain stops
after five rows in a row that it could not read. A healthy queue
skips nothing, so the cap costs a healthy tenant nothing.

A tenant whose row is GONE is a different case from a tenant that
cannot be read: its queued rows outlive it, because the queue table
has no foreign key on the tenant, and nothing else revisits them —
the drain reads the tenant's own row, and that row is what is
missing. So the drain drops them.

The budget bounds the drain's remote work, not its submission: a
submission is a row write and a Job create, and abandoning one half
way would leave a run row that holds a slot for ever.

The tenant drain is the isolated mode's drain. The budget is only
consulted in the isolated mode, and the budget counts a tenant's runs
across all of its repositories, so a tenant drain in the shared mode
would be more restrictive than the per-repo Lease it would replace.

Both drains build the submission's arguments the same way, so a
review the drain starts carries the pull request's title, body,
default branch and author. The tenant drain used to leave all four
empty, which meant every review it started — the only drain the
isolated mode uses — ran with an empty prompt context.

A submission whose Job cannot be created **parks** its run row. The
row was the tenant's reservation, and nothing else would release it:
the orphan pass only marks running rows, and the delivery had already
been acknowledged. Parking rather than closing matters — a closed row
is terminal, and a terminal row is read as a duplicate by the next
delivery of the same pull request, which would swallow the retry.

The same applies when the drain starts a head the parked row did not
name: the parked run row belongs to a SHA nothing will ever review,
and a pending row holds the tenant's slot, so the drain closes it and
points it at the run that replaced it — the same thing the per-repo
drain does. The close comes **before** the queued row is deleted. A
close that failed must leave the row behind, so the next tick tries
again: a parked run left pending holds the tenant's slot for ever,
and nothing else revisits a queued row whose coordinate is gone.

The budget is only consulted in the isolated mode. In the shared mode
the per-repo Lease is the serialiser, and the budget would be a new
restriction on behaviour every tenant already has.

**Writing the budget.** `store.SetMaxConcurrentReviews` is the write
path, and it takes one of three values:

| Value                          | Meaning                                           |
| ------------------------------ | ------------------------------------------------- |
| a positive number              | the tenant's own limit                            |
| `0`                            | the plan's default applies (the column's default) |
| `store.BudgetUnlimited` (`-1`) | no limit at all                                   |

A value below `BudgetUnlimited` is **rejected**, not clamped. A
clamp would turn a mistake into a limit without saying so, which is
how the unlimited value used to disappear: every negative number
became zero, and zero means the plan's default — so "no limit"
silently became "the plan's limit", and an operator had no way to say
what they meant.

A missing tenant is a no-op, the same race `PauseTenant` handles —
the operator's page is open, they delete the tenant, and the save
lands after the row is gone. The no-op is **reported**: the method
returns false when it wrote no row, so a caller can tell a tenant
that was never there from one that took the new budget. An empty
tenant id is an error, not a no-op.

There is no production caller yet. The admin console does not expose
the budget, so the column is written through the store by an
operator; the setter remains the column's only writer until the
console ships.

## Configuration

Read from env vars at startup. See [secrets.md](./secrets.md) for
sourcing. The receiver exits(1) at boot when a required var is
missing (main.go:202-216).

### Required at boot

| Var                       | Purpose                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `WEBHOOK_SECRET`          | HMAC secret for the legacy path + migration-window fallback. Must match the GitHub App webhook config.                   |
| `GITHUB_APP_ID`           | App ID (non-zero integer).                                                                                               |
| `GITHUB_APP_PRIVATE_KEY`  | PEM-encoded PKCS#1 RSA key.                                                                                              |
| `BOOP_JOB_TOKEN_SECRET`   | Per-Job HMAC secret (BOOP-13). Empty secret would 412 every runner POST.                                                 |
| `BOOP_SESSION_JWT_SECRET` | HS256 secret for session JWTs (BOOP-23/BOOP-24). NOTE: not yet wired into any manifest — see [secrets.md](./secrets.md). |

### Optional

| Var                                                                                          | Default                                                                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                                       | `8080`                                                                  | HTTP listen port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `JOB_IMAGE`                                                                                  | `ghcr.io/qubitquilt/boop-runner:stable`                                 | Image the receiver submits in Job pods. In-cluster `apps/k8s/base/config.yaml` pins a `@sha256:` digest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `TARGET_NAMESPACE`                                                                           | `dev-tools`                                                             | Namespace to submit Jobs into.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TENANT_PVC_STORAGE_CLASS`                                                                   | (empty)                                                                 | StorageClass for per-tenant-repo onboarding PVCs. Those claims request `ReadWriteMany`, so the class must be able to bind an RWX volume. Empty uses the cluster default, which is only correct when that default is RWX-capable; on a ReadWriteOnce-only default (bare-metal local-path) every onboarding PVC stays Pending and the repo never leaves `provisioning`. Set per cluster in `apps/k8s/base/config.yaml` / the overlay.                                                                                                                                                                                                                                               |
| `BOT_LOGIN`                                                                                  | (empty)                                                                 | Drops `issue_comment` events from this sender.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `LOG_LEVEL`                                                                                  | `info`                                                                  | `debug`/`info`/`warn`/`error`. JSON to stdout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_DATABASE_URL`                                                                          | (empty)                                                                 | Postgres DSN for the data layer (BOOP-47). Empty disables it (data endpoints 503). In-cluster: the `boop-db-url` key of `boop-secrets`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `BOOP_PLATFORM_ADMIN_IDS`                                                                    | (empty)                                                                 | Comma-separated GitHub user IDs stamped with the `platform_admin` claim. Unset = `/api/admin/*` 403s everyone (warned at boot).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PUBLIC_API_URL`                                                                             | (unset)                                                                 | Advertised public surface; logged at startup. Unset = in-cluster only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_GITHUB_BASE_URL`                                                                       | (unset)                                                                 | GitHub API host. Unset = real GitHub, which is the only supported value in production. Resolved once at boot into one `github.Endpoints` shared by the App client and the OAuth flow; an invalid value warns and falls back to real GitHub rather than failing boot. It exists so a local dev loop can point at a stub without a rebuild — it is NOT a mock switch and does not make any authz check pass. **GitHub Enterprise is not supported**: the browser flow is derived from the API base, so a GHE host like `https://ghe.example.com/api/v3` yields an authorize URL under `/api/v3` that 404s.                                                                          |
| `BOOP_KMS_PROVIDER`                                                                          | `noop`                                                                  | KMS provider. `noop` is dev/CI only (plaintext at rest). `openbao-transit` stores tenant secrets as OpenBao Transit ciphertext under a versioned envelope; see [secrets.md](./secrets.md#kms).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_KEEP_LEGACY_WEBHOOK_SECRET`                                                            | (off)                                                                   | `=1` keeps the legacy `WEBHOOK_SECRET` fallback for unknown tenants. Flip off after the homelab seed has run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BOOP_ORCHESTRATOR_DBOS`                                                                     | (off)                                                                   | BOOP-523..530: the durable orchestrator's platform switch. `=1` starts the in-process DBOS context at boot, routes all six review Job-creation paths onto `workflow.ReviewQueue`, wakes parked workflows from `RecordStatus`, projects workflow state into `runs.status`, and gates reconciler Job creation and orphan marking. Off (`0`, default) keeps the legacy direct-Job path unchanged. It is an environment variable and not a `feature_flags` row: that table has no platform scope, and the receiver reads its environment once at boot. The plan calls the flag `orchestrator_dbos`; the variable carries the receiver's `BOOP_` prefix like every other setting here. |
| `BOOP_DBOS_SYSTEM_DATABASE_URL`                                                              | (required when the orchestrator is on)                                  | BOOP-523/BOOP-530: the DSN of the DBOS system database. It is the receiver's own database, not a second one, and the receiver proves it at boot (`VerifySystemDatabase`): `dbos.workflow_status` must be visible from the receiver's own connection. Absent or empty while `BOOP_ORCHESTRATOR_DBOS=1` is a boot failure, not a failed delivery an hour later. Wired in `apps/k8s/base/deployment.yaml` from the existing `boop-secrets` / `boop-db-url` key (no new secret).                                                                                                                                                                                                      |
| `BOOP_DBOS_APPLICATION_NAME`                                                                 | `boop-receiver`                                                         | BOOP-523: the application's name in the DBOS system tables. It is what an operator sees in a query against `dbos.workflow_status`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_DBOS_APPLICATION_VERSION`                                                              | `phase1`                                                                | BOOP-523: the pinned application version. One value for the whole phase, not a per-release semver: a parked workflow recovers under the version it started on, and a bump strands the ones that are parked under the old one. A code change inside the phase uses `dbos.Patch`.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RUSTFS_ENDPOINT` / `RUSTFS_BUCKET` / `RUSTFS_BUCKET_RETENTION_DAYS`                         | `http://rustfs.rustfs.svc.cluster.local:9000` / `boop-artifacts` / `90` | BOOP-17 artifact store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`                                                    | (empty)                                                                 | BOOP-18 refuses to presign until both are set (503 on the artifacts endpoints).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BOOP_HOMELAB_TENANT_ID` (+ `_INSTALLATION_ID`, `_DISPLAY_NAME`, `_PLAN`, `_PRIORITY_CLASS`) | (empty)                                                                 | Seed the homelab tenant on a fresh DB; skipped when the tenants table is non-empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `OPENROUTER_MODEL`                                                                           | (empty)                                                                 | Forwarded to every review Job. Empty = loud Warn + the runner's sniff-gate throw.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `OPENROUTER_HTTP_REFERER` / `OPENROUTER_APP_TITLE` / `OPENROUTER_APP_CATEGORIES`             | (empty)                                                                 | App identity forwarded to the runner for OpenRouter attribution headers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BOOP_LLM_PROVIDER`                                                                          | `openrouter`                                                            | Model provider forwarded to every review Job: `openrouter` or `opencode`. `opencode` also needs `OPENCODE_API_KEY` on this Deployment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_OPENROUTER_API_KEY`                                                                    | (empty)                                                                 | BOOP-39/BOOP-40: the platform-level OpenRouter key. The `models/test` probe authenticates with it (503 when unset); when a tenant stores its own BYOK key in `tenant_secrets`, that key takes precedence on the tenant's Jobs and this value is the fallback. Sourced from the `boop-secrets` Secret's `OPENROUTER_API_KEY` key in cluster manifests.                                                                                                                                                                                                                                                                                                                             |
| `DB_RETENTION` / `DB_CLEANUP_INTERVAL` / `DB_VACUUM_INTERVAL`                                | store defaults                                                          | QUB-101 retention knobs (Go durations).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `BACKUP_DIR` / `BACKUP_EVERY` / `BACKUP_KEEP`                                                | `/backups` / store default / store default                              | QUB-101 backup loop; empty dir disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `RECONCILER_INTERVAL`                                                                        | store default                                                           | QUB-108 Job reconciler cadence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `INGRESS_ROUTE_INTERVAL`                                                                     | 30s                                                                     | BOOP-22 IngressRoute controller cadence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `RETRO_SAMPLER_INTERVAL`                                                                     | `0`                                                                     | BOOP-99 retrospective sampler cadence. **`0`/empty/negative disables the loop entirely** — the feature's default state is off, so the tables and write path can sit in production with no producer. Floored at `1m`. It also paces the BOOP-442 submission-retry pass, so killing the loop pauses retries too.                                                                                                                                                                                                                                                                                                                                                                    |
| `RETRO_REPO_ALLOWLIST`                                                                       | `qubitquilt/boop`                                                       | BOOP-99: comma-separated `owner/name` entries the sampler may pick from. **This allowlist is the gate** — it is deliberately not a feature flag, because flags affect runner behaviour only, never receiver routing — with the one deliberate exception: the `auto_fix` flag (BOOP-565) selects the run's profile, review → review-autofix; no other flag routes.                                                                                                                                                                                                                                                                                                                 |
| `RETRO_MAX_PER_WINDOW`                                                                       | `20`                                                                    | BOOP-99: hard per-window candidate cap. The five strata take a 60/15/10/10/5 split of it, each floored at one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `RETRO_MONTHLY_BUDGET_USD`                                                                   | `5.00`                                                                  | BOOP-105: monthly spend ceiling. Checked at the top of every tick, BEFORE any candidate is selected; at or over it the tick logs and dispatches nothing until the calendar month rolls. A parse error falls back to the default, never to `0`.                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## The tenant's themes (BOOP-553)

A theme is a product area. The foreman groups work into themes and the
learning runner accumulates knowledge under them, and the tenant may
also write one.

A theme carries a title, a one-line description of the product area, a
state and the goal it serves. The states are `proposed`, `confirmed`
and `archived`, and only a confirmed theme carries knowledge: until a
theme is confirmed, the foreman does not group work into it and the
learning runner does not accumulate under it.

**Two ways in.** A theme the tenant wrote is confirmed on creation:
the tenant is the authority on their own product areas. A theme the
foreman proposed lands `proposed` and waits under the console's "Needs
confirmation" band until the tenant confirms it, or renames it and
confirms it. Both land in the same table.

**Only a proposal can be confirmed.** The confirm transition moves a
proposal into the confirmed list, and nothing else does. A theme that
is already confirmed, or one the tenant archived, is refused with
`409`: the states run `proposed` to `confirmed` to `archived`, and a
retired product area does not come back on its own.

**The text is capped.** A title is at most 120 characters and a
description at most 200, the same caps the OpenAPI schema puts on the
request bodies. A request over the cap is refused with `422`, so the
server never stores a theme that breaks the contract it publishes.

**A rename moves the theme's name and nothing else.** The work already
grouped under the theme keeps the name it was grouped under, and the
theme's id does not move, so the work stays grouped under the same
theme. The entries are rows for that reason: a count alone could not
carry the old name.

**The routes** are tenant-admin gated, like the other tenant settings
surfaces:

| Method  | Path                                         | What it does                               |
| ------- | -------------------------------------------- | ------------------------------------------ |
| `GET`   | `/api/tenants/{id}/themes`                   | the themes, proposals first                |
| `POST`  | `/api/tenants/{id}/themes`                   | write a theme (confirmed on creation)      |
| `PATCH` | `/api/tenants/{id}/themes/{themeId}`         | rename a theme                             |
| `POST`  | `/api/tenants/{id}/themes/{themeId}/confirm` | confirm a proposal, with or without a name |
| `POST`  | `/api/tenants/{id}/themes/{themeId}/archive` | archive a theme                            |

The list carries each theme's entry count and when it last changed, so
the console's view does not have to ask twice.

The goal the theme serves is the goal's id. The goals table lands with
BOOP-551, so nothing reads the column yet.

## The event log (BOOP-536)

The receiver records every delivery it accepts. One row per delivery in
`webhook_events`, and the delivery id is the row's primary key.

Before this, the receiver kept its delivery ring in memory (4096
entries, a one-hour TTL, gone when the pod restarts) and recorded HMAC
outcomes in `audit_events`. Nothing else survived a restart, so a
redelivery that arrived after the pod moved was a first-time event.

**The row.** The event type, the delivery id, the tenant, the
installation, the subject (the pull request, the issue, the comment or
the installation the delivery is about), the pull request's number, the
head SHA, the comment's parent, the HMAC outcome, the received time
and the payload.

**The payload is the short-lived part.** It is kept for seven days
(`store.DefaultWebhookEventPayloadWindow`), capped at 64 KiB, and the
row says whether the body it holds is the whole one. The retention
sweep clears the payload column and nothing else.

**The row has a window too.** A row per delivery is unbounded growth,
so the row is deleted after ninety days
(`store.DefaultWebhookEventRowWindow`). The window is the two horizons
the row has to cover: the dedupe's (a redelivery has to find the row,
or the receiver does the work twice) and the graph importer's (the
link graph is built from these rows, and a delivery it has not read
yet has to still be here). Ninety days is longer than both. What the
window costs: a redelivery that arrives after it is a first-time
event, and the graph does not see the deliveries its importer missed
for longer than the window. The graph's own history is the graph's,
not this table's. The sweep deletes the rows in bounded batches, so a
backlog drains over a few sweeps rather than in one long statement.

**The dedupe.** The in-memory ring is the fast path and the table is
the authority. A redelivery after a receiver restart is therefore a
redelivery, not a first-time event, and no second Job is created. A
lookup that fails is an error rather than an answer: the receiver
answers 500, GitHub retries, and the work is done neither twice nor
not at all.

**The claim is atomic.** The row is written and the claim taken in one
statement (`store.ClaimWebhookEvent`), and the dispatch runs behind
the claim. Two deliveries of the same id that arrive at the same
moment cannot both hold it: one does the work, and the other is
answered as a duplicate. The claim is taken when the delivery id is
unknown and when the previous attempt failed. A row that says the
delivery finished is not claimable (it is a duplicate), and a row that
says the delivery was accepted is not claimable while its claim is
live: the receiver is holding it, and two deliveries must not do the
work twice. A claim that ran out (`store.DefaultWebhookEventClaimLease`,
five minutes) is claimable again, so a receiver that died holding it
does not swallow the delivery for the rest of the row's life.

**A failed delivery stays retryable.** The row's outcome says how the
handler finished: "completed" for a 2xx or a 3xx, "failed" for a 4xx
or a 5xx. A delivery that completed is a duplicate when it arrives
again. A delivery that failed is GitHub's to retry, and the retry
takes the claim again and refreshes the row's facts. The ring holds
only the deliveries that finished, and it is written after the table
has answered: a ring entry written first would swallow a delivery
whose table lookup failed, and a ring entry written for a failed
delivery would swallow that delivery's retry.

**The vocabulary.** The event types the receiver acts on are one list
(`webhookEventTypes`), and each of them has a rule that reads its
subject out of the payload. The list and the rules are checked against
each other in both directions, and the dispatch's default branch logs
an error for an event type the vocabulary names but no handler claims.
The routing table's default rows are checked against the same
vocabulary (BOOP-562).

**Tenant override bounds (BOOP-563).** The receiver enforces both
threshold and routing bounds in `internal/store/bounds.go`,
`internal/store/verdicts.go`, and `internal/store/routing.go`:

- **Criterion thresholds:** floor `0.5`, ceiling `0.95`, default `0.8`
  (mirrored from `apps/runner/src/lib/decisions/policy.ts`). Values that
  are non-finite or outside `[0.5, 0.95]` are rejected by
  `ValidateCriterionThreshold` with `store.ErrThresholdOutOfBounds`
  naming the broken bound and allowed range. `UpsertRunVerdict` wraps
  both `store.ErrInvalidRunVerdict` and `store.ErrThresholdOutOfBounds`.
- **Routing rules:** a tenant-scoped `UpsertRoutingRule`
  (`tenant_id != ""`) may disable a platform-enabled routing row
  (normalizing an empty `profile_name` to the platform default's
  profile) and may re-enable it on the same profile. It fails closed
  with `store.ErrRoutingBoundViolation` if a tenant tries to repoint a
  row at a different profile, override a platform-owned event with no
  profile (`installation`, `installation_repositories`), enable a
  platform-disabled row (such as `issues`), or add an unknown event
  route. A tenant-disabled row resolves as disabled (`("", false, nil)`
  from `resolveRoutingProfile`), so ingress acks `202` with status
  `routing_disabled` without enqueueing a workflow or creating a Job.

## The workflow definition reader (BOOP-535)

A workflow definition is a YAML document the receiver and the runner
both read, and they read different halves of it. The receiver reads
the workflow-level fields: the definition's id, its version, the runner
profile it runs under, the stage it starts at, how long it may run,
what it delivers and which child workflows it may dispatch. The runner
reads the stage-level fields: the stage list, each stage's exit
criteria, its retry budget, its rewind target and its deliverable.

The split is
[ADR-WORKFLOW-B-02](./adrs/ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16.md)
and
[ADR-WORKFLOW-B-04](./adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md)
decision 2: the runner interprets a definition's stages and judges the
work it did, and the receiver holds the workflow's position in time.
The receiver never learns what a stage means.

`internal/workflow/definition.go` is the receiver's half.
`ReadDefinition` takes the document's bytes and returns the
workflow-level fields; the stage-level fields are absent from its
struct on purpose, so a definition carrying a malformed stage still
reads here. The runner's reader is the one that refuses a malformed
stage, and the contract test
(`apps/runner/src/lib/definition.contract.test.ts`) catches either
before a Job sees the file.

A definition the receiver cannot describe is refused with the field
named: the receiver does not run a workflow it cannot say what it is.
The deadline is read with Go's duration parser, so the schema's
duration shape is that parser's (`72h`, `90m`, `1h30m`), and a
deadline that is not a budget (zero or less) is refused. The
identifiers the reader reads (the workflow id, the runner profile, the
entry, the goal's deliverable and the dispatch entries) have to be
tokens, the same rule the runner's schema applies.

**The readers share one corpus.**
`workflows/fixtures/readers.yaml` holds the receiver's reader and the
runner's schema to one verdict per workflow-level case, and the
receiver's reader test reads it. A rule one side reads differently
fails the other side's test.

`DefinitionDigest` is the sha256 of the definition's bytes in hex. The
receiver computes it and the runner verifies the bytes it received
against it. The two implementations (Go here, TypeScript in the
runner) are pinned to the same expected digest by their tests, so a
change to either one that moves the digest breaks a test on the other
side.

The schema's own README is `workflows/README.md`, next to the
definitions, and it carries the full field list and the split.

Nothing carries a definition to a Job yet. The reader takes bytes, and
the mechanism that delivers them (a per-Job ConfigMap, like the tenant
BYOK and provider Secrets, or a mounted one) is still open in
ADR-WORKFLOW-B-04. No path enqueues a workflow and no Job carries a
definition, so nothing about the receiver's behaviour changes with
this reader.

## The durable orchestrator (BOOP-523–BOOP-530)

When `BOOP_ORCHESTRATOR_DBOS=1`, the receiver runs its review pipeline
on DBOS Transact in-process instead of creating K8s Jobs inside the
HTTP request budget. Phase 1 (`BOOP-521`–`BOOP-530`) covers the DBOS
context and boot verification, unified `ReviewIntent` submission,
durable workflow execution and status projection, six-path ingress
enqueue, the `RecordStatus` wake bridge, reconciler ownership gating,
and Deployment wiring.

**The flag.** `BOOP_ORCHESTRATOR_DBOS=1` turns the orchestrator on.
It ships off (`0`) by default, and with it off the receiver keeps its
legacy direct-Job behavior: no DBOS context, no drain, no change to the
boot sequence. It is an environment variable and not a `feature_flags`
row, because that table has no platform scope and the receiver reads
its environment once at boot. See
[operations.md](./operations.md#durable-orchestrator-dbos-configuration-and-rollout-boop-530)
for rollout, rollback, and the flag retirement criterion.

**The boot order.** The DBOS context is created after the receiver's
store and before the HTTP server starts. The order is the point: the
receiver reads its environment once, so a configuration that is
missing or wrong has to fail the boot, loudly and with a named
reason, rather than surface as a failed delivery an hour later.

```
read the environment  ->  BOOP_DBOS_SYSTEM_DATABASE_URL missing?  ->  exit(1)
open the store        ->  create the DBOS context and launch it
                        ->  the system tables are in the receiver's database?  ->  exit(1)
serve HTTP
```

**One database, not two.** The DBOS system tables live in the
receiver's own Postgres database, under the `dbos` schema
(`ADR-WORKFLOW-B-02`, amended 2026-11-16). The receiver proves it
at boot rather than trusting it: `VerifySystemDatabase` queries
`dbos.workflow_status` over the receiver's own `BOOP_DATABASE_URL`
connection and fails boot if it is absent. Keeping both schemas in
one database eliminates a second DSN, a second secret, and a split
backup/restore boundary. At enqueue time (`enqueueIntent`),
`InsertQueuedRun` / `CreateRerun` atomically writes the `prs` row
(`ensurePR`) and the initial `runs` row (`status = queued`,
`workflow_id`, `enqueued_at`) in one transaction before calling
`Orchestrator.EnqueueReview`; if `EnqueueReview` fails after a fresh
insert, `RollbackQueuedRun` rolls back the queued row (and clears
`superseded_by_id` on a lineage rerun's parent) so a delivery is
never half-accepted, and if a retry finds an existing `queued` row
from a crash between commit and enqueue, it re-enqueues idempotently
under the stored `workflow_id`.

**The pinned version.** `BOOP_DBOS_APPLICATION_VERSION` is one value
for the whole phase (`phase1` by default), not a per-release semver.
A parked workflow recovers under the version it started on, and a
bump would strand every workflow parked under the old one. A code
change inside the phase uses `dbos.Patch`.

**The drain.** The pod's termination grace period is 30 seconds (the
Kubernetes default; the receiver's Deployment does not override it).
The HTTP server gets 15 of them and the drain gets 10, so both fit
and the drain is not cut short by a slow request. The drain runs
before the store closes: a workflow that is mid-step writes to the
store, and the store has to still be open when it does.

DBOS's shutdown takes no context, so a drain that overruns its window
cannot be stopped: it keeps running while the receiver tears the rest
down. The receiver asks the orchestrator whether the drain is done
before it closes the store, and a drain that is still in flight leaves
the store open for the process exit. A closed store under a live
goroutine loses a run.

A drained receiver leaves its parked workflows resumable. DBOS
cancels the in-flight workflows on the way out and leaves their rows
`PENDING`, so the next boot under the same application version
recovers them. That is the property the phase rests on: a receiver
restart between the Job create and the runner's terminal POST costs a
resumed step, not a lost run.

**The health check.** `/health?deep=1` reports the system database in
its JSON body as `disabled` (the orchestrator is off), `reachable`
(it answered) or `unreachable` (it did not). An unreachable system
database fails the deep check, because a receiver that cannot reach
it cannot orchestrate a review. The plain `/health` stays a cheap
always-200: the kubelet's liveness probe must not depend on a
database.

**One replica.** The receiver recovers a parked workflow only if the
executor that owns it comes back, and the executor identity defaults
to `local`. Run a single receiver replica until the phase revisits
it (`ADR-WORKFLOW-B-02`).

**The review workflow and status projection (BOOP-525, BOOP-529).** The
receiver registers one durable workflow (`review`) on the partitioned
`review` queue (`workflow.ReviewQueue`, partition key
`{tenant_id}/{owner}/{repo}`), with partition concurrency 1 in shared
mode and `dbos.WithPartitionConcurrency(workflow.ReviewPartitionConcurrency)`
= 10 in isolated mode (see the doc on `ReviewPartitionConcurrency`).
Its deterministic `workflow_id` is `review:{run_id}`
(`intent.WorkflowID()`), distinct
from the run ID (`boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`) and
stored on `runs.workflow_id` at enqueue time. It takes a `ReviewIntent`
and owns a run across its lifecycle:

1. **Submit (`submit-review-job`).** Calls the shared submit service
   (`SubmitIntent`). The step is idempotent: a step that re-runs after a
   crash finds the Job already there and the submit service answers with
   `duplicate`, which is success. The submit service keeps its own
   ordering — the `runs` row, then the Lease (in shared mode), then the
   Job — so the workflow never builds a Job itself. If submission fails
   while the workflow is active (`ctx.Err() == nil`), a
   `project-submit-failure` step marks `runs.status = failed` with
   `ended_at` and the error message while leaving `pr_pending_reviews`
   intact so a coalesced push is not lost. A contended submit parks the
   review (`webhook.ErrSubmissionParked`, from a held Lease, the tenant
   budget, or same-stack denial): step 1 ends the workflow cleanly
   without a receive and without projecting failure. With
   `BOOP_ORCHESTRATOR_DBOS=1`, the `parked-cleanup` step transitions
   the run to `canceled` and deletes its head-guarded
   `pr_pending_reviews` row so neither the run nor the PR is stranded
   with no queue drain to pick it up. With the flag off, the legacy
   queue drain handles the parked row and step 1 leaves it intact.
2. **Project running (`project-running`).** Immediately after Job
   acceptance, projects `runs.status = running` via `UpdateRunStatus` in
   its own step so a transient store error never fails step 1 or triggers
   `project-submit-failure` against a live Job. `UpdateRunStatus` stamps
   `started_at` on the first `running` transition and refuses to regress
   an already-terminal run on crash recovery; a transient error logs a
   warning and continues waiting on the live Job.
3. **Wait (`dbos.Recv`).** Parks on `TerminalTopic(runID)`
   (`review-terminal:{run_id}`) for the runner's terminal POST. The
   timeout (`ReceiveTimeout`) is the Job's `activeDeadlineSeconds` (1800
   for a first review, 2700 for a re-review, tenant or profile
   overridable, capped at 3300) plus the runner's five-minute
   post-deadline grace (`terminalSlack`). While the Job executes,
   `runs.status` stays `running`. A receiver shutdown or drain cancels
   `ctx` and leaves `runs.status` untouched so the restarted receiver
   resumes waiting on the same receive. If `ReceiveTimeout` expires or
   `Recv` fails while active, `reconcile-terminal` projects
   `runs.status = failed` with the timeout or error cause so the run
   does not stay stuck in `running`.
4. **Reconcile (`reconcile-terminal`).** Validates the terminal status
   (`succeeded`/`done`, `failed`, `canceled` — failing closed on any
   other value), writes `UpdateRunStatus`, finishes the latest
   `run_attempts` row (`passed` or `failed`, leaving an already-canceled
   run's attempt untouched), and clears the head-guarded
   `pr_pending_reviews` row for this run's `HeadSHA`. The workflow owns
   that clear; a failed submit never reaches this step, so the pending
   row stays in place.

**Cancel frees a partition slot (#1602, #1660).** A canceled run's
workflow is still parked on its terminal receive, and the queue runs
up to its mode's partition concurrency (1 in shared mode,
`ReviewPartitionConcurrency` = 10 in isolated mode) per tenant/repo
partition, so the workflow holds one of those slots until it is
canceled or the receive times out (35 minutes for a first review, 50
for a re-review).
`POST /api/admin/runs/{id}/cancel` therefore cancels the
workflow (`dbos.CancelWorkflow`, through the `ReviewEnqueuer` seam)
before it releases the repository Lease and drains the queue, so the
next queued review takes the freed slot as soon as the drain runs. The cancel
addresses `runs.workflow_id` when it is set and falls back to
`review:{run_id}` otherwise. It stays best-effort on the response: a
workflow that already completed returns `ErrReviewWorkflowNotFound` (no
slot is held, so the release and drain still run), and any cancel error
is logged while the run cancel still answers 202. A real cancel failure
skips the Lease release and queue drain with a warning that reports the
run and workflow id: draining then would enqueue the next review behind
the workflow that failed to cancel until its receive times out.

**Six-path ingress and completion bridge (BOOP-526, BOOP-527).** When
`BOOP_ORCHESTRATOR_DBOS=1`, all six review Job-creation paths
(`pull_request`, `issue_comment`, `synchronize`, the coalescing
dispatcher, the on-demand review POST, and the re-run path) resolve a
`ReviewIntent`, run the synchronous predicate gates (`checkReviewGates`
and `checkEmptySkillSet`), atomically persist the `prs` row (`ensurePR`)
and initial `runs` row (`status = queued`, `workflow_id = review:{run_id}`,
`enqueued_at`), and enqueue on `workflow.ReviewQueue` partitioned by
`{tenant_id}/{owner}/{repo}` instead of creating a K8s Job inside the
HTTP handler — returning HTTP `202` on webhook ingress without blocking
on a held Lease. With the flag off (the default), all six paths keep
their existing direct-Job behavior. On a terminal status POST
(`POST /api/runs/{id}/status`), `RecordStatus` reads `runs.workflow_id`,
records any runner-observed `latest_head_sha`, calls
`Orchestrator.NotifyRunTerminal` (`dbos.Send` to
`review-terminal:{run_id}`) to wake the parked workflow, and keeps
`dispatchPendingReview` off the HTTP path when
`BOOP_ORCHESTRATOR_DBOS=1`; an empty `workflow_id` or a
missing/already-completed workflow is a logged no-op so the runner's
POST still returns `204`.

**One owner per transition (BOOP-528).** When `BOOP_ORCHESTRATOR_DBOS=1`,
the K8s Job reconciler (`k8s_reconcile.go`) stops creating Jobs and
marking orphans so it never races a parked workflow:

- `reconcileJobsOnce` skips `dispatchPendingHeadIfIdle`, the
  orphaned-Lease repo drain (`drainQueuedReviewForRepoExcluding`), and
  the isolated-mode tenant drain (`drainQueuedReviewsForTenants`). The
  workflow's reconcile step and `workflow.ReviewQueue` own pending
  reviews and scheduling.
- `reconcileRunLifecycleOnce` skips `MarkOrphanedRuns` (the workflow's
  `ReceiveTimeout` owns the dead-Job case), while keeping
  `MarkCanceledRuns` for operator-canceled runs.
- Under both flag states, the reconciler keeps backfilling
  `failure_class` (`reconcileJobFailureClass`), releasing per-repo
  Leases with holder-identity CAS (`releaseLeaseForJob`), and reaping
  orphaned Leases (`reapOrphanedLeases`). With `BOOP_ORCHESTRATOR_DBOS`
  off, legacy reconciler behavior is unchanged.

**Concurrency contract under `BOOP_ORCHESTRATOR_DBOS=1`.** DBOS queue
partitioning (`workflow.ReviewQueue`, partitioned by
`{tenant_id}/{owner}/{repo}`) bounds per-repo review workflows; the
registered partition concurrency is chosen from `BOOP_REPO_MODE` by
`workflow.ReviewOptions`.

- **Shared mode (`BOOP_REPO_MODE=shared`, code default).** The queue
  registers `dbos.WithPartitionConcurrency(1)`, so workflows serialize
  per repository from enqueue through terminal reconciliation, matching
  the per-repo K8s Lease (`boop-<tenant>-<owner>-<repo>-lock`) that
  still serializes Job creation over the shared PVC working tree.
  Contended submissions park (`webhook.ErrSubmissionParked`) and the
  `parked-cleanup` step cancels their run and deletes their head-guarded
  `pr_pending_reviews` row, because the reconciler never drains
  Lease-contended rows into new Jobs under the flag. The Lease is
  released once on terminal Job completion or via `reapOrphanedLeases`
  with holder-identity CAS.
- **Isolated mode (`BOOP_REPO_MODE=isolated`, deployed).** Each review
  uses its own emptyDir working tree, so `submitIntent` takes no
  per-repo Lease and up to ten reviews of one repository run at once.
  The per-tenant concurrency budget
  (`ReserveRunWithinBudgetWithReason` in `internal/store/concurrency.go`)
  bounds concurrent reviews across all of a tenant's repositories (and
  same-stack serialization via `stack_root_key`), so a tenant with a
  smaller budget still runs fewer than ten at a time.

## Provider handoff

When a tenant has a `review` provider profile, the submit and rerun
paths decrypt its key and write a per-Job Secret containing
`provider-config.json` (provider, model, `base_url`, `protocol`) and
`provider-key`. The Job mounts it at `/secrets/provider` and gets
`BOOP_PROVIDER_CONFIG_PATH` / `BOOP_PROVIDER_KEY_PATH`; the runner
treats the profile as authoritative. The legacy platform/BYOK path is
only used when no profile exists and is removed in the cutover PR.

## Event handling

### `pull_request`

Reviewable actions: `opened`, plus the BOOP-162 auto-fix carve-out on
`synchronize` — a push that is both bot-authored (sender.login or the
head commit's committer account matching the App's bot login) and
carrying the whole-line `Auto-fix: boop` trailer submits the automatic
re-review of the fix commit; a commit-fetch error fails closed to the
ignored ack. Every other pull_request action (`reopened`, a plain
`synchronize`, `ready_for_review`, `closed`, `edited`, `assigned`, …)
is acked `ignored` and discarded. The narrow trigger matches the
product contract: Boop fires on the first open of a PR, and re-runs
after that go through the issue_comment path (`@BoopPr review`).
Subsequent pushes and reopens are deliberately not reviewable — a
fresh review on every push would race with the in-flight one. The
carve-out is the exception because the fix push arrives while the fix
Job is still finishing: in shared mode the Lease serializes the
re-review behind it.
The webhook's 8s wait ends in a 202 `queued` ack (see "Lease contention
queue" below); the reconciler's terminal pass starts the re-review once
the fix Job releases the Lease.

On a reviewable action, the receiver:

1. Builds the Job name from the head SHA: `boop-<owner>-<repo>-<number>-<sha7>`.
2. Calls `claimJobSlot` to dedupe (see below).
3. Computes the review number by counting prior `## Boop review` /
   `## Boop re-review #N` summary comments on the PR (the legacy
   `## 🐾 Boop's review` shape still matches for pre-2026-10 comments).
   The next review is `count + 1`.
4. Submits the Job. The runner posts the status comment.

### `issue_comment`

Triggered when a user comments `@BoopPr review` (or one of the natural
phrasings — see [request grammar](./webhook-contract.md#request-grammar))
on a PR. The receiver:

1. Filters to `action=created` and PR-only (`issue.pull_request` set).
2. Drops self-comments when `BOT_LOGIN` is set.
3. Verifies the comment actually requests a review (regex match).
4. Fetches the PR to learn the current head SHA + base ref.
5. Dedupes by Job name.
6. Submits the Job. A failed submit (including a queued or deduped
   delivery) returns without reacting.
7. Reacts to the comment with 👀 — only after Job creation
   succeeds, so the ack never precedes a started review.
   Best-effort: a failed reaction logs `add reaction` at WARN and
   the run proceeds (see
   [operations.md](./operations.md#comment-trigger-ack-reaction-boop-170)).
8. The runner posts the status comment on its first status update,
   with the trigger attribution the receiver forwards
   (`BOOP_SENDER_LOGIN`); the receiver posts no status comment
   itself.

Bare mentions and references to "review" (e.g. "the prior review was
great") do **not** trigger.

### `issues`

Accepted, HMAC-verified, and recorded durably in `webhook_events` with
issue subject coordinates (`subject_type = "issue"`,
`subject_ref = "<number>"`, `pr_number = NULL`). The receiver consults
`routing_rules` for `(tenant_id, "issues")`, whose platform default is
`triage` with `enabled = true` (migration v77, BOOP-571).

- When enabled (default): the receiver upserts the tenant-scoped
  `tickets` row (`source = "github_issue"`,
  `external_id = "<owner>/<repo>#<number>"`, `state = "new"`, or
  `"closed"` on `action = "closed"`, frozen `body` and SHA-256
  `body_digest`) before triage starts. For `opened` and `reopened`
  actions, it enqueues a durable `triage` workflow anchored to the
  ticket (`anchor_type = "ticket"`, `anchor_ref = <ticket_id>`) via
  `WorkflowDispatcher` and acks `202` with status `enqueued` (or
  `accepted` when the durable dispatcher is not configured), without
  writing a `prs` row. For `edited`, it updates the ticket record and
  recomputes `body_digest` (preserving advanced states) and acks `202`
  with status `ticket_updated` without re-triggering triage.
- When disabled (for example via a tenant routing override): the
  receiver upserts the ticket with `state = "not_run"` (or `"closed"`
  on close) and acks `202` with status `routing_disabled` without
  enqueuing a workflow.

Redeliveries for the same issue update the existing ticket in place
without creating duplicates or clearing existing goal adoptions.

## Tenant tickets (BOOP-560) and triage verdicts (BOOP-571)

Tickets are first-class, tenant-scoped work items stored in `tickets`
with append-only adoption history in `ticket_adoptions` (migration v75)
and durable machine-readable triage verdicts in `ticket_triage_verdicts`
(migration v77). The `triage` runner profile (seeded in migration v77)
carries `contents: read`, `metadata: read`, and `issues: write`
(`repository_scope = "repo"`, `job_deadline_seconds = 600`,
`resource_class = "light"`, `enabled_tools = ["workflow:dispatch"]`).

Tenant ticket endpoints require session auth and `member` role on the
tenant (cross-tenant or unknown ticket IDs return `404`), and project
the latest `triage_verdict` onto each returned `Ticket` (and onto
`TenantTicketDetailResponse`). Runner triage-verdict endpoints require
the per-Job `X-BOOP-Runner-Token`:

| Method | Path                                         | Purpose                                                                                                                                   |
| ------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/tenants/{id}/tickets`                  | List tickets (`adopted`, `state`, `source`, `goal_id`, `cursor`, `limit`), attaching the latest `triage_verdict` when present             |
| `GET`  | `/api/tenants/{id}/tickets/{ticketId}`       | Read one ticket with its append-only `adoptions` history and latest `triage_verdict`                                                      |
| `POST` | `/api/tenants/{id}/tickets/{ticketId}/adopt` | Atomically attach `goal_id` (and optional `theme_id`) and append a `ticket_adoptions` row                                                 |
| `POST` | `/api/runs/{id}/triage-verdict`              | Record or idempotently update (`run_id`) a triage verdict (`outcome`: `triaged` \| `not_run` + `reason`) and transition the linked ticket |
| `GET`  | `/api/runs/{id}/triage-verdict`              | Retrieve the triage verdict recorded for `run_id`                                                                                         |

## Tenant initiatives, goals, and acceptance criteria (BOOP-551)

Initiatives, goals, and per-goal acceptance criteria live in
`initiatives`, `goals`, and `goal_criteria` (migration v78). All three
tables cascade on tenant deletion (`ON DELETE CASCADE`).

- `initiatives` supports at most one level of nesting (`parent_id` must
  refer to a top-level initiative in the same tenant; an initiative that
  already has children cannot be placed under a parent).
- `goals` carries tenant-controlled `state` (`draft`, `active`,
  `blocked`, `met`, `abandoned`), optional `initiative_id`, optional
  `why`, and optional `deadline`.
- `goal_criteria` stores zero or more criteria per goal, enforcing one
  criterion per platform-fixed `dimension` (`ticket-completion`,
  `code-correctness`, `change-clarity`, `context-readiness`,
  `review-coverage`, `finding-severity`) and `threshold` bounds
  `[0.5, 0.95]` (default `0.8`). Editing or removing criteria updates
  only `goal_criteria` rows and never mutates historical `run_verdicts`.

All eight endpoints require session auth and `member` role on the tenant
(unknown or cross-tenant IDs return `404`):

| Method  | Path                                           | Purpose                                                                    |
| ------- | ---------------------------------------------- | -------------------------------------------------------------------------- |
| `GET`   | `/api/tenants/{id}/initiatives`                | List tenant initiatives newest-first                                       |
| `POST`  | `/api/tenants/{id}/initiatives`                | Create an initiative (enforces 1-level nesting)                            |
| `GET`   | `/api/tenants/{id}/initiatives/{initiativeId}` | Read one initiative                                                        |
| `PATCH` | `/api/tenants/{id}/initiatives/{initiativeId}` | Update an initiative's title, description, or parent (1-level nesting max) |
| `GET`   | `/api/tenants/{id}/goals`                      | List tenant goals with ordered acceptance criteria                         |
| `POST`  | `/api/tenants/{id}/goals`                      | Create a goal with zero or more validated acceptance criteria              |
| `GET`   | `/api/tenants/{id}/goals/{goalId}`             | Read one goal and its acceptance criteria                                  |
| `PATCH` | `/api/tenants/{id}/goals/{goalId}`             | Update a goal's fields, tenant-controlled state, or acceptance criteria    |

## Durable development plans (BOOP-572)

Development plans and theme-grouped plan items live in `plans` and
`plan_items` (migration v79). Both tables cascade on tenant deletion
(`ON DELETE CASCADE`). Migration v79 also seeds the `planning` runner
profile with `contents: read`, `metadata: read`, and `issues: read`
(`repository_scope = "repo"`, `job_deadline_seconds = 900`,
`resource_class = "light"`, `enabled_tools = ["workflow:dispatch"]`).
The planning runner reads the ticket and the repository; it does not
write code and cannot push.

- `plans` stores one durable plan per `run_id` (unique constraint for
  idempotent runner retries), carrying `goal_id`, closed `status`
  (`ready`, `in_flight`, `completed`, `superseded`), frozen input
  coordinates (`input_ticket_digest`, `input_repo_ref`,
  `input_repo_sha`), and `proposed_themes_json` for unconfirmed themes
  requiring tenant confirmation.
- `plan_items` stores ordered items carrying `theme_id`, `ticket_id`,
  `title`, `branch`, `pr_number`, `pr_url`, `scope`,
  `definition_of_done`, and closed `state` (`planned`, `in_flight`,
  `in_review`, `done`, `blocked`). Every plan item must name a theme
  owned by the same tenant in `state = 'confirmed'`; missing or
  unconfirmed (`proposed` or `archived`) themes are refused with `400`.
- Recording a plan transitions a `draft` goal to `active` (preserving
  `met` and `abandoned`) and advances referenced tickets from
  `new`/`not_run`/`triaged` to `planned`.

Runner plan endpoints require the per-Job `X-BOOP-Runner-Token` and
restrict writes to runs under the `planning` or `coding-foreman`
profile; tenant goal plan reads require session auth and `member` role
(`plan: null` when the goal has no plan yet, `404` when the goal does
not exist in the tenant):

| Method | Path                                       | Purpose                                                                                                      |
| ------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `POST` | `/api/runs/{id}/plan`                      | Record or idempotently update (`run_id`) a durable plan with confirmed theme groups                          |
| `GET`  | `/api/runs/{id}/plan`                      | Retrieve the durable plan recorded for `run_id`                                                              |
| `GET`  | `/api/tenants/{id}/goals/{goalId}/plan`    | Read the latest durable plan for a goal (`plan: null` when unplanned; `404` if missing)                      |
| `POST` | `/api/tenants/{id}/plans/{planId}/approve` | Record the tenant approval of a plan (`ready` -> `approved`, tenant admin; `409` when not awaiting approval) |

## Coding runs and the per-plan cost cap (BOOP-573)

Migration v80 seeds the `coding` runner profile with `contents: write`,
`metadata: read`, `issues: write`, and `pull_requests: write` narrowed
from the existing platform App ceiling exactly as `review-autofix`
does (`repository_scope = "repo"`, `job_deadline_seconds = 1800` inside
the 3300s installation-token cap, `resource_class = "standard"`, no
`workflow:dispatch` scope). The trust envelope is recorded in
[`2026-12-24-coding-trust-envelope.md`](./references/2026-12-24-coding-trust-envelope.md).

`plans` gains `cost_cap_usd` (nullable; set at plan creation through
`RecordPlanRequest.cost_cap_usd`, no global default amount exists) and
`coding_cost_usd` (the accumulated coding cost, default `0`). A coding
run records its outcome against its plan at
`POST /api/runs/{id}/coding-result` (per-Job runner token, `coding`
profile runs only): the run's cost is added to the plan's accumulated
coding cost and, when the run opened a pull request, the plan item
stores `pr_number`/`pr_url`, moves to `in_review`, and gains a
`plan_item_has_pr` edge row. Dispatch of further `coding` work naming
the plan (`payload.plan_id`) is refused with `403 cost_cap_exceeded`
once the recorded cost reaches the plan's own cap, and refused with
`404 plan_not_found` when the named plan does not exist for the
tenant — an uncapped dispatch would spend against a plan that can
never record the cost. An unset cap is record-only and never refuses,
as is a dispatch that names no plan.

## Coding foreman, approval, and merge records (BOOP-574)

Migration v81 seeds the `coding-foreman` runner profile with `contents: write`
and `pull_requests: write` narrowed from the existing platform App ceiling
(`repository_scope = "repo"`, `job_deadline_seconds = 1800`, `resource_class =
"standard"`), holding `workflow:dispatch` scope so the foreman can dispatch
coding runners. The trust envelope is recorded in
[`2026-12-24-coding-foreman-trust-envelope.md`](./references/2026-12-24-coding-foreman-trust-envelope.md).
`plans` gains `approved_at`/`approved_by` and its status vocabulary widens
additively with `approved` and `halted`; `merge_records` stores one durable
row per merge attempt (the receiver half of BOOP-556).

Approval is a tenant-admin transition
(`POST /api/tenants/{id}/plans/{planId}/approve`, session + tenant-admin
role): `ready` -> `approved` with the approving actor and time recorded,
refused with `409` from any other state. Dispatch of `coding` work naming a
plan is refused fail-closed unless the plan is approved or in flight —
`403 plan_not_approved`, `403 plan_halted`, on top of the cost-cap and
`plan_not_found` refusals above — so no approval means no coder dispatch.

The durable foreman workflow (DBOS, one per plan) owns sequencing: it parks
on the plan's signal topic until approval lands, submits foreman slice Jobs
(whose inputs ride `BOOP_FOREMAN_SLICE_JSON`), and advances on signals fed
by the coding-result, verdict, approval, slice-result, and merge-record
writes. Signals are wake-ups only; the workflow re-reads the durable plan,
verdicts, and merge records before acting. The dispatch workflow's executor
is now wired in `main.go`: a `coding` dispatch loads the named plan item and
stamps it into the coder Job as `BOOP_CODING_PLAN_ITEM_JSON` (with any
foreman feedback), a `coding-foreman` dispatch enqueues the foreman
workflow, and other facets keep the acceptance-only default.

A foreman run reports each merge attempt at
`POST /api/runs/{id}/merge-record` (per-Job runner token,
`coding-foreman` profile runs only) and each slice outcome at
`POST /api/runs/{id}/foreman-slice-result`. A `merged` record marks the item
`done`; a `merge_refused_by_branch_protection` record halts the plan and
blocks the item in the same transaction — the distinct outcome, never a
generic failure.

## Tenant acceptance results and merge record reads (BOOP-556, #1066)

The runner stays the only publisher: `POST /api/runs/{id}/verdict` and
`POST /api/runs/{id}/merge-record` write the durable rows. The tenant
console reads a projection of those rows (`internal/store/acceptance.go`)
over four session + `member`-gated endpoints:

| Method | Path                                                               | Purpose                                                                   |
| ------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `GET`  | `/api/tenants/{id}/runs/{runID}/acceptance-results`                | Both verdict dimensions on one run's latest verdict; `[]` when no verdict |
| `GET`  | `/api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results` | The newest recorded review verdict's results on a pull request            |
| `GET`  | `/api/tenants/{id}/goals/{goalId}/acceptance-results`              | Latest result per goal criterion in criterion order                       |
| `GET`  | `/api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records`      | Durable merge attempts for a pull request, oldest first                   |

Each `AcceptanceResult` carries the criterion (dimension, question and
threshold), the plain answer, the measured confidence, `met`, the evidence
that decided it, its source, and `recorded_at`. Goal criteria supply the
question and threshold when a run is linked to a planned goal; otherwise
the platform defaults apply. `met` is derived solely from the confidence
against the criterion's threshold, and `evidence` carries the verdict's
missing findings (the plain answer is not repeated). A criterion with no
recorded verdict has `confidence` omitted, `run_id` omitted, `attempt: 0`,
and `met: false` — unmeasured is never met, and the goal's progress and
"Blocked" reading are derived from these results in the console without
mutating the tenant-controlled `goals.state`. An in-flight review run with
no verdict never hides an earlier recorded verdict on the same pull
request. Unknown or cross-tenant runs, goals, or pull requests return `404`.

## Learning runs and knowledge entries (BOOP-575)

Migration v82 seeds the `learning` runner profile read-only:
`contents: read`, `metadata: read`, `issues: read`, and
`pull_requests: read` scoped to the one repository
(`repository_scope = "repo"`, `job_deadline_seconds = 900`,
`resource_class = "light"`), holding no `workflow:dispatch` scope.
The learning runner writes no code and pushes nothing; its only
writes are knowledge entries in this store. The trust envelope is
recorded in
[`2026-12-24-learning-trust-envelope.md`](./references/2026-12-24-learning-trust-envelope.md).

The trigger is a push to the base branch. The receiver accepts
`push` webhook deliveries: the handler dispatches one learning run
per push to the branch the payload names as the repository default
branch, on the push's head commit, routed through the platform
default `push` -> `learning` routing rule (seeded by migration v82
and by `DefaultRoutingRules`). Pushes to any other branch, tag
pushes, and branch deletions are acknowledged and ignored, and a
redelivery of the same delivery dispatches nothing new. The
dispatch executor stamps the run's context into the Job environment
as `BOOP_LEARNING_CONTEXT_JSON`, built from store rows: the pull
requests and tickets the edge graph links to the head commit, the
tenant's themes with their states, the linked tickets' goals with
their criteria, and the linked runs' latest verdict scores. There
are no runner-facing read endpoints for this context.

A learning run records each entry at
`POST /api/runs/{id}/knowledge` (per-Job runner token, `learning`
profile runs only). The store refuses an entry with no run behind
it, an entry under a theme that is not `confirmed`, an impact claim
with neither pull-request nor ticket evidence, and goal progress
against a goal that carries no criteria; a direct base-branch push
with no linked pull request or ticket records provenance only, with
an empty impact. Recording an entry also groups one `theme_entries`
row under the theme, and `RecordThemeEntry` itself now refuses
unconfirmed themes. Tenants read a theme's entries (member role) at
`GET /api/tenants/{id}/themes/{themeId}/knowledge`, newest first,
each with its provenance (run, ticket or commit, pull request when
present, learned-at, confidence).

## Link graph (BOOP-561)

Typed, tenant-scoped edges between tickets, pull requests, commits, and
review runs live in `edges` (migration v76; node and kind vocabularies
widened by migration v80), with closed node types
(`ticket`, `pr`, `commit`, `run`, `plan_item`) and edge kinds (`pr_has_review`,
`pr_has_commit`, `ticket_has_pr`, `run_evaluates_commit`, `plan_item_has_pr`). Inserts are
idempotent on `(tenant_id, from_type, from_ref, to_type, to_ref, kind)`
and cascade on tenant deletion. Persisting a tenant-scoped PR review run
records its `pr_has_review`, `pr_has_commit`, and `run_evaluates_commit`
edges in the same transaction. `LinkTicketToPR` (`ticket_has_pr`) and
`GetTicketLineage` (ticket → PR → commit → run → latest verdict in one
tenant-scoped SQL query) are currently store-layer primitives; no
webhook or HTTP route writes `ticket_has_pr` or calls `GetTicketLineage`
yet.

## Dedup (`claimJobSlot`)

The Job name encodes the head SHA. Both the K8s API and the durable
`runs` table decide whether a run already exists for this head:

| Existing Job status        | Action                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing` (no Job)         | Check the canonical `runs` row: submit a new Job when absent or `running`/`pending`; for `pull_request` webhooks, ack `duplicate` when terminal (BOOP-511).     |
| `active` (running)         | Ack `duplicate`. Do not re-submit.                                                                                                                              |
| `succeeded` (already done) | Ack `duplicate`. For `issue_comment` triggers, post a "Already sniffed `<sha>`" reply.                                                                          |
| `failed`                   | Ack `duplicate` for `pull_request` webhooks when the canonical `runs` row is terminal; otherwise delete the failed Job (background propagation) and submit new. |

This runs **before** posting the status comment. A duplicate delivery
must not leave a stranded 👀.

The Job probe is bounded by the Job's TTL: `TTLSecondsAfterFinished`
reaps a finished Job an hour after it completes, whereas the `runs`
table does not TTL. Both webhook and explicit re-review paths consult
the canonical `runs` row, failing closed on a store error:

- **Explicit re-review triggers** (`POST .../review` and `@BoopPr review`)
  take the `-r{N}` re-review name with `parent_run_id` anchored on the
  prior run (BOOP-510) when that prior run is terminal (`succeeded`,
  `failed`, or `canceled`). The new run id gives the runner's
  resume-on-start an empty stage state instead of the prior run's passed
  list, which it would otherwise read and refuse to review.
- **Event-driven `pull_request` webhook deliveries** (and coalesced
  follow-ups) are not re-review requests: when the canonical `runs` row
  is terminal, `claimWebhookJobSlot` / `submitJobCore` ack `duplicate`
  and create no Job (BOOP-511), so a late redelivery or a reopened PR
  whose head did not move neither re-enters the runner nor overwrites
  the prior run row.
- **Crash recovery** keeps the canonical name on every path: a
  `running` or `pending` row has no duplicate ack and no `-r{N}` rename,
  so the replacement pod resumes the same run id.

A first review (no row), the dashboard re-run, and the retrigger paths
name their runs explicitly and are untouched.

## The run identity (BOOP-522)

The run id is three things at once: the K8s Job name, the `runs`
table's primary key, and the URL path segment in every runner POST.
Its format is therefore a contract, and BOOP-522 replaced the old one.

```
boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}
```

- **The facet** is the runner profile's name (`review` today,
  `review-autofix` with BOOP-565). One axis, not two: the facet
  values are the profile names, so a Job's name and its run's profile
  agree by construction.
- **The owner and the repo** are truncated to ten characters each.
  The truncation is decoration; uniqueness does not depend on it.
- **`d10`** is the first ten hex characters of
  `sha256(tenant | facet | owner | repo | anchor* | sha7 | attempt)`,
  where `anchor*` is the anchor's hash tokens (BOOP-559). A PR anchor
  hashes the bare pull request number, exactly as BOOP-522 did, so a
  redelivery after the anchor model landed still resolves the run the
  old receiver named. Every other anchor type hashes both `anchor_type`
  and `anchor_ref`, so a review of a SHA on a pull request and a
  planning run of the same SHA on a ticket are two runs. The digest
  carries the full values, so two repositories whose names truncate to
  the same ten characters still get different ids, and two tenants on
  one GitHub org reviewing the same pull request get different ids.
- **The attempt** is 0 for the first run of a head SHA and the next
  number for a re-run. It is the `runs.attempt` column, and it
  replaced the `-r{N}` suffix the old format put in the name.

The length is `38 + len(facet)`. The longest facet is 14 characters,
so the longest name is 52 — eleven under the Kubernetes Job name cap
of 63. The old format had no budget at all and could reach 158
characters, which the Job create rejects with a 422: a long owner and
repo already produced a review that never ran.

**Nothing parses a run id.** The coordinates live in columns and in
the Job's own metadata:

| Where              | What it carries                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `runs`             | `owner`, `repo`, `pr_number`, `anchor_type`, `anchor_ref`, `commit_sha`, `facet`, `attempt`, `tenant_id` |
| `runs.workflow_id` | the orchestrator's workflow that owns the run (`review:{run_id}`, BOOP-523/BOOP-526)                     |
| Job labels         | `app`, `pr-number`, `sha`, `boop/facet`, `boop/tenant`                                                   |
| Job annotations    | `boop/owner`, `boop/repo`, `boop/number`, `boop/sha`, `boop/facet`, `boop/tenant`                        |

**The anchor (BOOP-559).** A run names the subject it is about.
`anchor_type` is a closed list owned by the store — `pr`, `ticket`,
`branch`, `repo` — and `anchor_ref` names that subject. A review writes
`pr` and the pull request number, and keeps the number in `pr_number`,
so every PR-scoped query is unchanged. `pr_number` is nullable: a
triage, planning or coding run has no pull request yet and skips
`ensurePR`. The runs-to-prs composite FK stays NOT VALID and MATCH
SIMPLE, so a NULL number does not make it check and a row with a PR is
still checked. `GET /api/tenants/{id}/runs` filters to the `review`
facet by default; `?facet=` is the one override.

The reconciler and the coalescing path read the annotations and the
label rather than a name prefix, and the active-review check filters
by the facet label: a coding run on a pull request is not a review of
it.

**The upgrade window.** A Job and a `runs` row created before
BOOP-522 still carry the old id, `boop-{owner}-{repo}-{pr}-{sha7}`.
A delivery that arrives after the deployment looks that id up as
well, so a redelivery finds the pre-upgrade run instead of reviewing
the same pull request a second time. The legacy id is only ever
looked up: it never names a new run.

## The review intent and the submit service (BOOP-524)

Six paths create a review Job: the `pull_request` webhook, the
`issue_comment` webhook, the `synchronize` webhook, the coalescing
dispatcher, the on-demand review API and the re-run path. They do not
agree on how. Three call `submitJob` and reach `submitJobCore`, two
call `submitJobCore` directly, and the re-run path built its own Job
spec and never touched `submitJobCore` at all.

There is now one shape for all six.

**The intent** (`internal/webhook/intent.go`) is what a path produces:
the coordinates, the profile, the attempt, the reason, the cohort, the
retrigger and the tenant's resolved settings. It is JSON
serializable, because the orchestrator enqueues it (BOOP-525) and the
workflow's input is that shape.

**The resolvers** turn a source into an intent:

| Resolver                    | Source                                                     |
| --------------------------- | ---------------------------------------------------------- |
| `resolveIntentFromDelivery` | a webhook delivery (pull request, comment, coalesced push) |
| `resolveIntentFromOnDemand` | the tenant's "Review now" request                          |
| `resolveIntentFromPriorRun` | a re-run of a prior run                                    |

**The submit service** (`internal/webhook/submit.go`) takes an intent
and creates the Job. It is the only code that calls `buildJob` and
`createJob`, and it keeps the ordering every path has always had:

```
the runs row is written  ->  the Lease is acquired  ->  the Job is created
```

The order is load-bearing. The runner's first telemetry POST has to
find the run row (QUB-101), and the Lease has to be held before the
pod starts (BOOP-16).

In the isolated mode the middle step is gone: nothing two reviews of
one repository share needs a Lease, so the order is

```
the runs row is written  ->  the tenant's budget is checked  ->  the Job is created
```

and the budget's check and the row's write are one transaction, so
the slot is reserved by the same write that creates the row. A
submission for a repository whose Lease another holder has starts the
review instead of parking it, because the isolated mode takes no
Lease.

**The predicate gates** are one named step (`checkReviewGates`), and
they run before anything is submitted: a refused review writes no run
row and creates no Job. Each gate keeps its current answer — the
pause (a paused tenant is refused with no reset time, an unverifiable
pause fails closed), the allowed repositories, the monthly budget
and the skip-review label. They live in `internal/webhook/policy.go`,
not beside the intent: whether a review may run changes on its own
schedule, and the intent's wire shape does not change with it.

The empty skill set is the one gate of that step that needs the
tenant's configuration, so it is a gate of its own
(`checkEmptySkillSet`) and runs after the configuration is read. That
is the order the configuration read has always had: the gates answer
first, so a request the pause, the allow-list or the budget gate
refuses never reads the tenant's configuration row.

**The review number** is resolved once, from the coordinate
(`tenant_id`, `owner`, `repo`, `pr_number`): the first review of a
pull request is 1. It used to come from GitHub's count of the bot's
prior comments, which three paths computed three ways and the re-run
path did not compute at all. The store's count is the honest one: it
counts the runs, including the ones that never got to comment. Without
the data layer there are no runs to count, so the count comes from the
pull request's own comments: the source the receiver used before the
coordinate count existed, so a store-disabled install keeps numbering
its reviews the way it did instead of answering 1 for every review.

A run that is resumed keeps the number its row already carries. A
submit that wrote its run row and then failed to create its Job is
retried, and the retry resumes the same run: counting the row the
first attempt wrote would answer a second review number for a run
that is the pull request's first.

Two consequences of the unification are worth naming:

- A re-review's Job now carries its parent's id in
  `BOOP_PARENT_RUN_ID` and in the `boop/parent-run-id` annotation on
  every path, not only on the dashboard's re-run. The runner reads the
  variable for the prompt's prior-run context.
- The re-run path takes no Lease. It is operator-initiated and may
  legitimately run while the review it re-runs is still going, so the
  intent carries no Lease name and the submit service acquires none.

When `BOOP_ORCHESTRATOR_DBOS=1`, all six paths route their resolved
intent through `enqueueIntent` onto `workflow.ReviewQueue` (BOOP-526)
instead of calling `submitIntent` inside the HTTP handler. With the flag
off (the default), all six paths still submit directly as before.

## Review Job (`jobbuilder.go`)

There is no YAML template. `internal/webhook/jobbuilder.go` builds
the Job object in Go per request (BOOP-21); per-tenant variation
is data, not `__PLACEHOLDER__` substitution. What a review Job
carries:

- **The runner profile (BOOP-538).** A profile is the runner type as
  data (`ADR-WORKFLOW-B-03`): the `profiles` table carries the name,
  the token permissions, the repository scope, the enabled tool set,
  the `engine` (`opencode`, the runner's embedded host), the Job
  deadline and the resource class. The receiver resolves the profile
  when it builds a Job, and an unknown profile name is refused at
  resolution, not at Job create: the receiver does not build a Job it
  cannot describe. One profile exists today, `review`, and it
  reproduces today's behaviour exactly — the full-scope installation
  token, the App private key mount, the standard deadline. The
  credential questions are open (`ADR-WORKFLOW-B-03`, questions 2, 3
  and 4), so nothing narrows a token, removes the App key mount, or
  splits autofix into its own profile yet.
- **Env:** `PR_OWNER`, `PR_REPO`, `PR_NUMBER`, `PR_HEAD_SHA`,
  `PR_BASE_REF`, `PR_PREVIOUS_HEAD_SHA`, `PR_TITLE` (capped at 512 UTF-8
  bytes), `PR_BODY` (capped at 8 KiB UTF-8 bytes) (from the PR payload
  or GitHub fetch);
  `BOOP_STACK_PLAN_JSON` (#1364 — resolved only when the `stack_plan`
  feature flag is enabled for the run, and omitted on default-branch and
  non-stack PRs so flag-off and default-branch deliveries make no open-PR
  list API call; for stacked PRs carries a capped JSON stamp with
  `status: "resolved"`, the bottom-to-top rung chain, and the bottom PR's
  capped title/body when admitted, or `status: "unresolved"` with an
  explicit `reason` when the chain cannot be resolved or admitted);
  `BOOP_STACK_VECTOR_JSON` (#1367 — canonical JSON stamp of the ordered
  ancestor head SHAs plus root base ref/SHA that a stacked review was
  computed against; also recorded on `runs.stack_vector` and exposed on
  existing run reads alongside `stale`, `stale_at`, and `stale_reason`;
  omitted for non-stacked PRs);
  `BOOP_STACK_ANCESTOR_DELTA_JSON` (#1367 — optional `{ancestor_pr, before_sha, after_sha}`
  stamp carried when a descendant review is re-enqueued after an ancestor
  `synchronize` delivery);
  **Stack serialization and staleness repair (#1367):** same-stack Job
  submissions are serialized by stack root key (`<owner>/<repo>#<bottomPR>`)
  in both isolated mode (inside the per-tenant concurrency transaction) and
  legacy mode, parking colliding stack members in `pr_pending_reviews`
  until the active stack run finishes (non-stacked PRs are unaffected).
  When a `synchronize` webhook moves an ancestor PR (`before` → `after`),
  the receiver marks descendant reviews whose recorded `stack_vector`
  includes that ancestor stale, invalidates the `pr_findings` dedupe
  fingerprints held by those stale runs, and enqueues one coalesced
  follow-up per affected descendant carrying only the moved ancestor's
  `before` → `after` delta;
  `BOOP_PROFILE` (the resolved profile's name);
  `BOOP_GITHUB_TOKEN_PATH` (a pointer to the mounted narrowed
  installation token); `BOOP_STATUS_COMMENT_ID`, `BOOP_REACTION_COMMENT_ID`,
  `BOOP_REVIEW_NUMBER` (from the request); `BOOP_DASHBOARD_URL`,
  `BOOP_DASHBOARD_TOKEN`, `BOOP_JOB_NAME`; `OPENROUTER_MODEL`,
  `OPENROUTER_HTTP_REFERER`/`_APP_TITLE`/`_APP_CATEGORIES`;
  `BOOP_OPENROUTER_API_KEY_PATH`;
  `BOOP_MODEL_ROUTING_JSON` (BOOP-309 — the diff-size routing table
  the runner picks the run's model from, forwarded from the
  receiver's own optional env var of the same name);
  `BOOP_CONFIG_SRC`;
  plus the BOOP-30 inline config JSONs and BOOP-15 PVC vars.
- **Secrets are file mounts, not env:** `OPENROUTER_API_KEY` mounts
  from `boop-secrets` at `defaultMode 0400`; the runner reads it via
  `BOOP_OPENROUTER_API_KEY_PATH`. The GitHub credential the run uses is
  a per-Job installation token the receiver minted for the run's
  profile — mounted the same way, carried as
  `BOOP_GITHUB_TOKEN_PATH`, never as a value in the spec. A
  prompt-injected LLM reading `/proc/self/environ` cannot exfiltrate
  either.
- **The tenant's own BYOK key (BOOP-293, BOOP-440)** is no different. When
  `tenant_secrets` holds an `openrouter` row, the submit, rerun, and
  retrospective paths resolve the current key and write a per-Job
  Secret `<job-name>-byok`. The Job mounts it at
  `/secrets/tenant-openrouter-api-key`, `defaultMode 0400`;
  `BOOP_OPENROUTER_API_KEY_PATH` is repointed at that mount, so the
  env block stays a pointer and no API key value appears anywhere in
  the Job spec. The Secret carries an `ownerReference` to the Job, so
  `TTLSecondsAfterFinished` reaps it with the Job. A failed Secret
  create deletes the Job and fails the submission. No stored key means
  no Secret, no extra volume, and the pointer keeps naming the
  platform mount. A stored key that cannot be decrypted fails the Job
  submission rather than silently using the platform key.
- **Per-Job token:** `BOOP_DASHBOARD_TOKEN` is an HMAC minted from
  `BOOP_JOB_TOKEN_SECRET`, scoped to `BOOP_JOB_NAME`, expiring at
  `activeDeadline + grace` (jobbuilder.go:899-903,
  `jobtoken.go mintJobToken`).
- **PriorityClassName** stamped from the tenant's plan via the
  `tenants.priority_class` column (BOOP-20; empty string omits the
  field).
- **Runner profile (BOOP-538, BOOP-564, BOOP-565):** the receiver
  resolves one profile per Job (`profiles` table; `review` and
  `review-autofix` today) and refuses an unknown name at resolution,
  before a Job is built. When the run's resolved feature flags carry
  `auto_fix=true`, a webhook submission is dispatched as
  `review-autofix` (BOOP-565: the run executes under that profile and
  its facet enters the run id, so two runs of one head SHA differ by
  facet). That is the only receiver routing any flag performs. A
  re-run inherits the facet of the run it re-runs regardless of the
  current flag state. The profile's deadline overrides the
  resolved deadline, and its resource class names the platform's
  resource envelope. The profile's `token_permissions` (a JSON object
  of GitHub permission names to `read`/`write`) and
  `repository_scope` (`repo` = the run's repository, `full` = the
  whole installation) are the data the receiver mints the Job's
  installation token from. The `review` profile cannot push
  (`contents: read`); `review-autofix` can (`contents: write`,
  pushed only to the branch the run is given). The App private key
  (`GITHUB_APP_PRIVATE_KEY`) is mounted nowhere in a runner Job: the
  receiver mints the token at submit time, one per Job, and writes it
  into a per-Job Secret `<job-name>-github-token` with an
  `ownerReference` to the Job, which the TTL reaps with the Job. The
  pod mounts it as a 0400 file at `/secrets/github-token`. The
  runner reads the file and holds no App credential.
- **Installation-token lifetime:** an installation token lasts one
  hour, so the effective `activeDeadlineSeconds` — the tenant's
  `runner_resources` override and the profile's deadline included —
  is capped at 3300 seconds (`installationDeadlineCapSecs`,
  below the one-hour TTL `installationTokenTTLSecs`). A run killed
  by the deadline has already finished; a deadline beyond the token's
  life would be killed by an expired credential instead. No
  per-Job refresh endpoint exists; the `coding` profile's 1800s deadline
  stays inside the cap by decision (BOOP-573). The per-Job HMAC token is minted
  with the same effective deadline plus the 5-minute drain grace.
- **The one bounded retry on the mint:** a transient GitHub API
  failure is retried once (a short pause, no other side effects)
  before the submission fails closed — no Job, no unauthenticated
  runner — and the pending run row is closed.
- **Resources:** parsed from the tenant config's `runner_resources`
  doc (`cpu_request`/`cpu_limit`/`memory_request`/`memory_limit`);
  zero fields keep the built-in defaults (BOOP-30). The profile's
  resource class sits between the two (BOOP-538): the class names the
  platform's envelope, and the tenant's values are applied over it per
  field, so a tenant that set one field keeps the profile's defaults
  for the others.
- **Deadline:** `activeDeadlineSeconds` resolves through
  `resolveJobDeadlineSecs` (`jobbuilder.go`): the tenant's
  `runner_resources.active_deadline_seconds` when set, otherwise 1800 s
  for a first review and 2700 s for a re-review (`ReviewNumber > 1` —
  a re-review re-adjudicates the prior findings and needs the
  headroom; BOOP-455). The resolved profile's deadline overrides that
  value when it carries one (BOOP-538). The same resolved value rides
  the env as `BOOP_JOB_DEADLINE_SECS` so the runner can budget its
  remaining wall time, and it expires the per-Job token. The admin
  run-log stream bounds its own fallback with the tenant's live
  deadline and the run row's review number, not with the profile.
- **Lifecycle:** `backoffLimit: 0` (QUB-102 — a failed Job stays
  failed; re-run via `boop runs rerun` or a new SHA),
  `activeDeadlineSeconds` (see Deadline above),
  `ttlSecondsAfterFinished: 3600`,
  `restartPolicy: Never`, `runAsUser=1000`/`runAsNonRoot`.
- **Volumes:** `boop-runner-config` ConfigMap at
  `/home/runner/.config/runner` (read-only) and the per-tenant PVC
  at the `subPath` `<tenant>/<owner>-<name>` (BOOP-15). The
  ConfigMap's `items` list must stay in lockstep with
  `apps/k8s/base/kustomization.yaml` `configMapGenerator.files`.
  In the isolated mode the Job carries one more: a `job-work`
  emptyDir at `/job`, the review's private checkout, sized by the
  tenant's storage quota. It is a sibling of the PVC's mount rather
  than a path inside it, because Kubernetes does not support one
  volume mounted under another.

## GitHub App client (`internal/github`)

Thin wrapper around `github.com/google/go-github/v68` with the App auth
flow:

- `appJWT(now)` mints a 10-min JWT signed with the App's RSA private key
  (30s leeway on `iat`).
- `installationClient(ctx)` returns a `*github.Client` authenticated as
  the installation. Caches the token until (expiry − 5 min). The cache is
  guarded by a `sync.Mutex`; safe for concurrent use.
- `FetchPullRequest(ctx, owner, repo, n)` returns the head SHA + base ref
  - title — what the receiver needs to build a Job when triggered by
    `issue_comment`.
- `PostIssueComment`, `UpdateIssueComment`, `AddCommentReaction` —
  surface used by the status thread.
- `CountPriorReviews(ctx, owner, repo, n, headSHA)` — paginates issue
  comments, counts those whose body matches the review-header regex.
  Used to compute the next review number (`count + 1`; falls back to 1
  on GitHub API errors so a transient hiccup never blocks a review)
  and the previous-head delta anchor (`PR_PREVIOUS_HEAD_SHA`). Pass
  `NoHeadSHAFilter` (the named empty sentinel) when a caller has no
  incoming head SHA to compare and only needs the count; the anchor is
  then left untouched by the same-SHA rule. The count includes every
  prior summary, including degraded ones, but two skip rules (#1128)
  gate the anchor: when `headSHA` is set, the guard compares only the
  MOST RECENT prior summary's `boop-head-sha` marker and leaves the
  anchor empty if it equals `headSHA`, so a same-SHA re-review walks
  the full `base...head` range instead of an empty diff; and a
  degraded summary cannot anchor (nor fall back to an older anchor) so
  a push after an incomplete review covers everything it never
  reviewed. Known limitation of the newest-only guard: a PR reviewed
  at A -> B -> A returns B as the anchor on the second review of A.
  Completeness is signalled by the runner's
  `<!-- boop-review-degraded: <reason> -->` marker beside
  `boop-head-sha`; for summaries already on disk without the marker,
  the legacy "could not run to completion" placeholder text is used.

### Review header regex (must stay in lockstep with the runner)

`priorReviewHeaderRegex` matches `## Boop review`,
`## Boop re-review`, `## Boop re-review #2`, and the legacy
`## 🐾 Boop's review` shapes (pre-2026-10 comments). The
companion `ReviewSummaryHeader(n)` formats the current shape. The
runner's `apps/runner/src/review-header.ts` mirrors both. Tests on
both sides
pin the format.

## Tests

```
cd apps/receiver
make test     # go test ./...
make vet      # go vet ./...
```

### The DBOS spike (BOOP-521)

`internal/workflow/spike` is a measurement, not a permanent second
test suite. It runs the ten checks the Phase 1 engine rests on and
writes the results to
`docs/references/dbos-spike-results.md`, one row per check
with the measured value and a PASS or a FAIL.

The spike is opt-in, because the receiver's suite is already ten
minutes of wall clock and the repo's speed discipline says every
cost is flagged:

```sh
cd apps/receiver
BOOP_DBUS_SPIKE=1 \
BOOP_TEST_DATABASE_URL=postgres://boop:boop@localhost:5432/boop?sslmode=disable \
  go test ./internal/workflow/spike/ -run TestDBOSSpike -count=1 -v
```

The run that produced the committed artifact is in
[references/dbos-spike-results.md](./references/dbos-spike-results.md):
nine of ten checks pass, against a local Postgres 16.14 with DBOS
`v1.8.0`. The one that does not is the pinned application version, and
the artifact says what it measured: the version on a workflow's own row
does not keep a later executor from picking the workflow up, so what
protects a parked workflow is that every deployment in the phase runs
the same version.

The artifact's name carries no date. The package that owns it rewrites
it every time the spike runs, so a dated name would break every
reference to it on every run.

Coverage by file:

- `internal/webhook/verify_test.go` — HMAC verify, `isReviewableAction`,
  `requestsReview` (extensive positive/negative regex cases).
- `internal/webhook/handler_test.go` — `buildJobName`, `shortSHA`,
  `duplicateReviewReply`, and the slug/legacy webhook pipeline
  (including the unknown-slug 404 path).
- `internal/webhook/prs_hook_test.go` — the BOOP-29
  tracked-PR upsert-before-gates behavior
  (`TestHandlePullRequest_TracksPREGardlessOfAction`).
- `internal/webhook/reviews_test.go` — `collectReviews` grouping +
  windowing, `reviewFromJob` with full and sparse labels,
  `humanStatus` table, end-to-end `ListReviews` via a fake clientset
  (label selector excludes non-boop Jobs), 503 path on K8s List error.
- The BOOP-10–BOOP-21/BOOP-31 multi-tenant wave:
  `tenant_api_test.go` (tenant-API end-to-end),
  `tenant_config_test.go` (config API end-to-end + 422/input guards),
  `tenant_policy_gates_test.go` (allowed-repos and monthly-budget
  gates), `boop274_test.go` (BOOP-31 tenant endpoints: runs filters,
  feedback, PRs, run-scoped access), `lease_test.go` (BOOP-16
  leases), `pvc_test.go` (BOOP-15 tenant PVC subpaths),
  `jobtoken_test.go` (BOOP-13 per-Job HMAC tokens),
  `onboarding_test.go` (BOOP-14 repo provisioning),
  `router_controller_test.go` (BOOP-22 ingress host reconciliation).
- `internal/github/review_header_test.go` — `ReviewSummaryHeader(n)` for
  `n=0,1,2,3,10`; `IsBoopReviewSummary` for the live format plus tolerant
  historical forms.

## Local run

```
cd apps/receiver
make build                   # ./bin/receiver
export WEBHOOK_SECRET=$(openssl rand -hex 32)
export GITHUB_APP_ID=...     # boot-required
export GITHUB_APP_PRIVATE_KEY="$(cat /path/to/key.pem)"
export BOOP_JOB_TOKEN_SECRET=$(openssl rand -hex 32)
export BOOP_SESSION_JWT_SECRET=$(openssl rand -hex 32)
export KUBECONFIG=~/.kube/config
./bin/receiver
```

For real GitHub events, use smee.io to forward webhooks to
`http://localhost:8080/webhook/legacy` (or a per-tenant
`http://localhost:8080/webhook/<slug>`); a bare `/webhook` is a 404.

## Build

```
make docker-build IMAGE=ghcr.io/qubitquilt/boop-receiver:dev
make docker-push
```

The image is multi-stage: `golang:1.26-alpine` builder (go.mod pins
`go 1.26.0`), distroless runtime, non-root. The binary is
`CGO_ENABLED=0` for static linking.

## Failure modes

- **Signature verify fails.** 412 + log line. The request never touches
  the K8s API.
- **Body > 1 MiB.** 411 + log. The receiver caps at `1<<20` bytes.
- **K8s API down.** 500 + log. The webhook is dropped, GitHub will
  redeliver.
- **GitHub API down (issue_comment).** 502 + log. Same as above; the
  K8s API and GitHub API are both external dependencies.
- **Job build fails.** 500 + log. The Go-built Job spec is static;
  only plausible cause is a tenant row with malformed override data.
- **Create job fails.** 500 + log. Most often RBAC drift.

## Webhook routing: slug + legacy (BOOP-22)

Two POST endpoints, one pipeline (`handleWebhookWithSlug`):

- `POST /webhook/{slug}` — the slug is the tenant id. The tenant row
  is resolved by slug **before** HMAC verify, so the secret is
  correctly scoped without trusting `X-GitHub-Installation-ID`. Unknown
  slug = 404 before any crypto work; HMAC always verifies against the
  tenant's KMS-decrypted secret.
- `POST /webhook/legacy` — resolves the tenant from the body's
  `installation.id` after HMAC; falls back to `WEBHOOK_SECRET` only
  while `BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1` (main.go:146). A bare
  `/webhook` is a deliberate 404.

`StartIngressRouteController` (router_controller.go) polls the tenants
table (default 30s, `INGRESS_ROUTE_INTERVAL`) and reconciles one Traefik
IngressRoute CR per tenant, named `boop-webhook-<slug>`, so Traefik
forwards the prefix to the receiver Service. Already-exists is success;
drift is corrected by delete + recreate.

## GitHub App installation onboarding (BOOP-23 + BOOP-114)

`installation` and `installation_repositories` events onboard a tenant:

- `installation action=created` — upsert the tenants row, upsert the
  installer's admin membership, and — on the per-tenant path — set the
  `X-Boop-Session-Setup` response header with a 24h HS256 session JWT
  (installation.go). Added/removed repos sync via
  `installation_repositories` (`added`/`removed`), one PVC + Lease +
  init Job per repo. Webhook secrets are stored KMS-encrypted
  (`tenants.webhook_secret_enc`); the plaintext never touches disk.
- **A legacy-path signup provisions deactivated (BOOP-114).** A
  platform-App install whose account has no tenant row yet upserts the
  row, stamps the installer's admin membership, writes one
  `tenant_repos` row per repo — and pauses the tenant. No PVC, Lease,
  or init Job is created while paused; provisioning happens at
  activation, when `POST /api/admin/tenants/{id}/resume` runs
  `OnboardTenantRepo` for every repo whose `onboarding_state` is not
  `ready` and then clears the flag. The admin tenant list is the
  signup queue. An install webhook never moves the paused state of a
  tenant that already exists (BOOP-113 keeps `paused` writable only
  through `PauseTenant`), and pausing does not deprovision.

### `POST /api/admin/tenants/{id}/resume` contract (#1140 observability pass)

The endpoint answers `200 {"tenant_id", "paused": false}` once the
provisioning **submission** for every not-ready `tenant_repos` row
has succeeded and `PauseTenant` has cleared the flag. On a store
error or a failed PVC / Lease / init-Job submission it answers
`500` and leaves the tenant paused; on an unknown tenant it answers
`404`. Response semantics are unchanged by #1140 — the sync-vs-async
decision is still open with the maintainer.

What resume does **not** wait for: the init Job's clone and LFS pull.
`OnboardTenantRepo` writes the `tenant_repos` row in
`onboarding_state='provisioning'` and submits the init Job; the Job's
completion callback later flips it to `ready`, and the onboarding
reconciler marks it `failed` when the Job is terminal or vanishes
past its grace. So a `200` from resume means "submitted", not
"clone succeeded" — the first review can still fail until the Job
finishes.

Operator visibility without `kubectl`:

- Every repo's submission writes a `provision.resume.repo.ok` audit row
  (actor = the admin session, `target_id` = tenant id, details =
  owner, name, PVC, Lease, init Job name); a failed submission writes
  `provision.resume.<step>.failed` (step ∈ `data`, `kube`, `namespace`,
  `names`, `pvc`, `lease`, `init_job`, `token`, `tenant`, `repo`) with
  the owner, name, and error, and
  marks that `tenant_repos` row `onboarding_state='failed'` so the
  admin tenant detail repos tab shows the problem immediately. A
  repo-listing failure writes `provision.resume.repos.failed`. The
  `provision.resume.*` prefix is deliberately disjoint from the
  reconciler's `provision.init_job.failed` verdict action.
- When the reconciler later finds a terminal or vanished init Job,
  it marks the row `failed` and writes `provision.init_job.failed`
  with actor `system:onboarding-reconciler` and the failure reason in
  details. All `provision.*` rows target the tenant, so they appear
  in the admin tenant detail audit tab and the platform audit feed.
- `GET /api/admin/system/health` reports
  `now.failed_provisioning_tenants`: the count of distinct tenants
  with at least one `tenant_repos` row in `onboarding_state='failed'`.
  A failed provisioning pass is not a run and does not enter any run
  status or failure-class count.

## Session auth (BOOP-24)

`internal/auth` owns session identity: `GET /auth/tenant/{slug}/login`
starts the tenant App's GitHub OAuth flow, `/auth/callback`
exchanges the code with a CSRF nonce, verifies the
`tenant_memberships` row, and issues the `boop_session` cookie (24h
HS256 JWT, `auth/session.go SessionJWTTTL`). `POST /auth/logout`
revokes the jti.

**Static callback (BOOP-86).** The callback carries no tenant in
its path. `Login` seeds two host-only cookies (`Path=/auth/`,
`HttpOnly`, `Secure`, `SameSite=Lax`, 10 min): `boop_oauth_state`
(the CSRF nonce) and `boop_oauth_tenant` (the slug). The callback
verifies the state first, then resolves the tenant from its own
cookie; a missing slug cookie is a 411, never a fall-through to a
default tenant. GitHub matches `redirect_uri` exactly, so the
registered URL is the single `https://app.booppr.com/auth/callback`
for every tenant. The slug does not ride `state` because the
callback uses it to select the `client_secret` it decrypts — a
client-controlled slug would let an attacker pick whose credentials
the exchange runs against. This drops the path as a second factor:
the state check is a constant-time compare against an unguessable
`randomHex(32)`, and a wrong slug no longer matches the
`redirect_uri` GitHub saw, so the exchange is rejected.
`RequireSession` gates the tenant + admin API surfaces; tokens with
<6h remaining are refreshed on use (new jti, same cookie). The
`installation` flow's setup header and the OAuth callback mint through
the same session manager.

**Skill resolution (BOOP-49).** The `skills` table (seeded from
the generated skill index — `apps/receiver/skills/skill_seed.json`,
written by the runner's `gen-skill-index.ts`; one source of truth,
a catalog edit regenerates both) backs the dispatch menu.
`ResolveSkills` produces the eligible menu per tenant: enabled +
tier-eligible → intersect `tenant_config.default_skill_set` (null
= the whole eligible set) → ordered by name. The tier's
`tier_skill_quotas.max_packets_per_review` (3/5/8/12) is the
packet **ceiling**, not a menu cap — the receiver returns every
eligible skill and the runner's `selectSkills` caps the panel at
the quota (BOOP-343 follow-up: the classifier ranks the full
eligible set, so a confident pick is never silently dropped and
the per-type fallback has coverage). The Job carries
`BOOP_SKILLS_JSON` (eligible menu), `BOOP_SKILL_QUOTA`, and
`BOOP_SKILLS_TIER_MIN`. An empty resolution (everything disabled
or excluded) is a submit-time 422 with the reason. Admin PATCHes
audit `skill.<name>.update` / `tier.<tier>.update`.

**Packet set and packet ceiling (BOOP-1370).** The tier
ceilings count **packets**, not skills. A packet is one contract
or behavior reviewed under one concern bundle; a bundle is a
named group of catalog skills that answer the same question kind.
The stored column is renamed — `tier_skill_quotas.max_skills_per_review`
became `max_packets_per_review` in migration v70, and the ladder's
numbers (solo 3, power_solo 5, team 8, enterprise 12) did not
change. The table keeps its name; the column carries the unit.

`ResolvePacketSet` resolves the packet set for a tenant's tier:
the concern bundles the tier may dispatch, each with the question
it answers, the contract kinds it applies to, its always-on flag,
and the skills it dispatches. The bundles come from
`ResolveConcernBundles`, so a row the runner's catalog no longer
has never resolves and a disabled bundle never resolves — a stale
row cannot reach a Job. A bundle whose skills are all disabled,
above the tier, or outside the tenant's allow-list drops out; a
bundle with some runnable skills keeps those and drops the rest.

The ceiling is the per-review packet budget, not a cap on the
set: the set is every concern the tier may use, the plan (runner
side) picks the packets out of it, and the plan stops at the
ceiling and says so when a change needs more packets than the tier
buys. The always-on bundles (`maintainability` for api, behavior,
and data contracts; `documentation` for docs contracts) apply to
every contract of the kinds they cover, so they spend a packet
slot on a review that touches those contracts.

The Job carries the packet set in `BOOP_PACKET_SET_JSON` (BOOP-1378),
beside `BOOP_SKILL_QUOTA` — the same number, read by today's dispatch
as the skill-panel ceiling it caps. The runner binds the packet set as
its **bundle menu** (the concern bundles the plan may assign and a
packet may dispatch under) and keeps the resolved skill set as its
**skill menu** (the fallback's dispatch panel). The two menus have
separate owners on the runner side, so binding one never replaces the
other.

The ceiling rides the Job twice: `BOOP_SKILL_QUOTA` (which the plan
applies) and the packet set's `quota` (which the boot log
reports). Both are the tier's `max_packets_per_review`, read from the
same row, so they agree; the runner logs a line when they do not.

**PR-type default pools (BOOP-49).** The classifier's
per-type fallback dispatch pools — previously the runner's static
`PR_TYPE_DEFAULT_POOLS` map — live in `pr_type_experts`,
seeded at boot from the embedded
`apps/receiver/pr_type_experts/pr_type_experts_seed.json`
(generated from the runner's static map by
`gen-skill-index.ts`, so the seed and the runner fallback cannot
drift). The Job carries `BOOP_PR_TYPE_EXPERTS_JSON`
(`{"<pr-type>": ["skill", ...]}`); the runner binds it as the
fallback when the classifier returns no ranked list. Admin
`GET/PATCH /api/admin/pr_type_experts[/{pr_type}]` read and
override a pool — every named skill must exist in the catalog,
and a PATCH audits `pr_type_experts.<pr_type>.update`.

**Concern bundles (BOOP-1369).** The catalog's concern bundles — a
named group of skills that answer the same question kind — live in
`concern_bundles` (the bundle, its question kind, its contract
kinds, its always-on flag) and `concern_bundle_skills` (the
membership). Both are seeded at boot from the embedded
`apps/receiver/skills/bundle_seed.json`, which the runner's
`gen-skill-index.ts` writes from the same catalog the runner's
bundle index is generated from. The seed is parsed once at boot
(`seedGlobalFixtures`), and the store takes the entries rather than
reading the file, so a seed shape change fails at boot instead of
inside a request; the store keeps them, because the resolved set
filters against the catalog at request time. `ResolveConcernBundles` returns the bundles the
runner's catalog actually has, each carrying only the skills the
catalog gives it: a row left behind by a catalog that dropped (or
renamed) a bundle never resolves, and neither does a membership row
for a skill the catalog removed from a bundle — the same filters the
runner's `bundleSkills()` and `resolvedMenu()` apply. The resolved
shape is a type of its own, separate from the row, so a column
rename cannot break a consumer. The bundle set reaches the Job in #1378; the packet set that carries it
is `ResolvePacketSet` (BOOP-1370).

**Tenant-authored lenses (BOOP-341).** `tenant_config.custom_skills`
holds the tenant's own review lenses. The entry shape is
`{name, prompt}` plus an optional `model` and `temperature`
(in `[0, 2]`); `name` is capped at 64 **code points** (not bytes —
the zod mirror counts the same way), the array at 25 entries, names
are unique, and unknown keys are rejected — `skill_set`, accepted
since BOOP-30 and read by nothing, is gone.

`prompt` is **required**: the runner has always skipped a
prompt-less entry, so accepting one produced a lens the tenant saw
saved that never dispatched. A stored `name` must also equal its
trimmed form, because the name is the dispatch key and the telemetry
`lens` value — a padded name would make the saved row disagree with
the reported run. The console trims before sending, so only a direct
API client reaches that rejection.

`validateCustomSkills` lives in
`internal/tenantconfig/fields.go`; the tenant console mirrors it
in `apps/web-tenant/src/lib/config-schemas.ts`. The wire field and
the DB column stay `custom_skills` for compatibility (renaming them
would break every stored tenant); identifiers introduced by BOOP-341
say "lens".

Migration v34 normalizes stored documents to this shape before the
validator enforces it — dropping prompt-less entries, collapsing
duplicate names last-wins (matching the runner's parse), and
rebuilding each entry as `{name, prompt}`. Without it a stored row
holding an entry the stricter validator rejects would 422 on the
next PATCH, and because a PATCH replaces the array wholesale, that
locks the tenant out of editing the field at all.

A lens's `model` id is shape-checked only, never resolved against a
catalog: the receiver has no static allowlist (an id is proven by
the live `POST .../models/test` probe), the same posture
`validateModels` takes for a stage's model.

The lenses reach the Job as `BOOP_CUSTOM_SKILLS_JSON`. They count
against the tenant's dispatch quota alongside the catalog panel —
the runner caps the whole panel at one number — so they are bounded
by spend, not only by the 25-entry storage cap.

**Persona assembly (BOOP-48).** `internal/persona` resolves the
review voice: the `personas` row (seeded from the embedded
`personas/*.json` fixtures — direct/lighthearted/formal — on first
boot; edits go through the admin PATCH, never the fixtures) plus the
tenant's `persona_addendum` produce the final prompt document. The
addendum algorithm fills only the slots the persona declares:
vocabulary overrides → soft rules, forbidden terms/behaviors →
`addendum_constraints`, tone sliders + naming/notes →
`addendum_guidance`. `hard_rules` survive every mutation and the
runner feeds them as the non-negotiable `<hard_rules>` block. The
Job carries `BOOP_PERSONA_JSON` (resolved), `BOOP_PERSONA_ADDENDUM_JSON`
(raw), and `BOOP_PERSONA_SLUG`.

**CLI loopback flow (BOOP-46).** `login?cli=1&client_id=boop-cli&state=<csrf>&port=<port>`
carries the CLI's loopback context through the OAuth dance; the
callback mints a one-time exchange code (2 min TTL) and 302s the
browser to `http://127.0.0.1:<port>/callback?code=..&state=..`. The
CLI trades it at `POST cli-callback` for the JWT in JSON. The tenant's
`tenants.allowed_cli_client_ids` (migration v20, backfilled
`["boop-cli"]`) gates the flow at login and again at exchange.
`POST /auth/tenant/{slug}/refresh` re-issues the session for the CLI.

**Admin sign-in (BOOP-87).** `GET /auth/admin/login` +
`/auth/admin/callback` run the platform-admin flow over the _same_
GitHub OAuth surface the tenant flow uses (`githubOAuthAPI`), with the
platform App's credentials (`BOOP_PLATFORM_OAUTH_CLIENT_ID` /
`_SECRET`). A state cookie is seeded at login and constant-time
compared at the callback; there is no nonce cookie, because GitHub's
response carries no ID token to hold a nonce claim. The callback
exchanges the code, resolves the profile, and calls
`GET /orgs/qubitquilt/memberships/{user}` on the _same fresh access
token_ — the caller's own token answers the membership question, so
no database row is consulted. That read is bounded by the App's
installation permissions: the BoopPr App must carry the organization
`Members: read` permission, or GitHub answers 414 "Resource not
accessible by integration" and the callback 502s
([issue #371](https://github.com/qubitquilt/boop/issues/371)). Only
role `admin` (an org owner) is admitted; anything else gets a
receiver-side 414 page, and a GitHub failure is a 502 rather than a
pass, because an unknown answer must not open the console.

The `redirect_uri` is derived from `BOOP_ADMIN_UI_URL`
(`https://admin.booppr.com/auth/admin/callback`), never `PUBLIC_API_URL` —
that is the tenant origin (`app.booppr.com`) and would send GitHub's
callback to the wrong host. The admin UI proxies `/auth/*` to the
receiver same-origin, so the UI origin is the registered callback
origin. The registered App callback URLs are the tenant one above and
this admin one (BOOP-85).

On success `MintAdminSession(sub)` stamps `platform_admin`
unconditionally, so the `/api/admin/*` gate needs no change. `sub` is
the **GitHub user id**, the same identity shape `SessionClaims.Subject`
carries on the tenant side. Identity is shared; authority is not —
tenant checks `tenant_memberships`, admin checks org ownership.
`RequireSession` falls back to the admin cookie for the `/api/admin/*`
gate (claims: `sub`, `platform_admin: true`, `exp`, `jti`; no
refresh-on-use — 24h fixed window). Audit actors from admin sessions
carry the `admin:` prefix (`github:` for tenant sessions). The prefix
comes from the cookie `RequireSession` verified, not from the subject's
shape — both surfaces mint a GitHub user id, so the subject cannot
distinguish them. `ListAuditEventsForTenant` scopes a tenant's audit
page to `github:<member id>` actors; admin rows surface through the
widened `ListAuditEventsForTenantAdmin`.

**Two separate cookies, by design.** `boop_session` (tenant, signed
with `BOOP_SESSION_JWT_SECRET`) and `boop_admin_session` (admin,
signed with `BOOP_ADMIN_SESSION_JWT_SECRET`) are both **host-only**:
no `Domain=` attribute. A domain-wide cookie would reach `api.`,
`hooks.`, and the `booppr.com` marketing site, so one XSS on any of
them would exfiltrate both sessions. The two surfaces authenticate
independently; an operator signing into both carries two cookies and
the double sign-in is accepted. See [secrets.md](./secrets.md#admin-sso-surface-boop-279).

**`platform_admins` is vestigial for login.** Nothing reads the table
for admission any more — BOOP-87 replaced it with GitHub org
ownership. It still backs the BOOP-44 settings UI
(`GET/POST/DELETE /api/admin/settings/admins`). Whether to delete it or
keep it as an explicit deny-list is a separate decision.

## RBAC middleware (BOOP-25)

Composition is load-bearing: `RequireSession` outermost, then
`RequireTenantRole(role)` or `RequirePlatformAdmin`. Role lookups are
cached in a 60s in-memory LRU (BOOP-25); membership changes take up
to 60s to apply. The middleware fails closed — a store error denies.
`BOOP_PLATFORM_ADMIN_IDS` stamps the `platform_admin` claim; an empty
list 403s every `/api/admin/*` call.

## Plans and quotas (BOOP-26)

`internal/store/pricing.go` is the pricing ladder as code:
`PlanSpecFor(plan)` resolves Solo / Power Solo / Team / Enterprise to
priority class, storage quota, monthly review-limit metadata, and
review depth. Every writer of the tenants table — onboarding, the
homelab seed, the config API — stamps the same values. Unknown or
empty plans fall back to Solo's settings.

The **review-depth ladder** (BOOP-329) is the other axis of the same
table: a review runs at `base`, `plus` or `apex`, and each plan buys
the depths up to its own (Solo → base, Power Solo → plus, Team and
Enterprise → apex). The receiver forwards the plan's deepest depth
on the Job as `BOOP_REVIEW_MAX_DEPTH`, and the runner holds its
auto-selected depth at it — a plan that buys Base never runs an Apex
review. `DepthSpecFor` resolves an unknown depth to base, the
shallowest and cheapest review, so a typo degrades to less review
rather than more. The money side — what a depth spends from the
bundled allowance — is the pricing epic's, and its numbers are
re-validated against `/api/stats` before publishing.

## Lease + onboarding controller (BOOP-14/BOOP-16)

`OnboardTenantRepo` creates a per-tenant-repo PVC (`RWX`), a Lease
(`boop-<tenant>-<owner>-<name>-lock`), and a heavy-clone init Job, and
writes the tenant-repo row as `provisioning`. The row is written
**before** the Job is submitted: the complete callback updates a row by
key and treats a missing row as a no-op, so a Job that finished first
would report success into nothing. The init Job's internal complete
callback flips `tenant_repos.onboarding_state` to `ready` and stamps the
cloned head SHA and the row's `provisioning_since` is cleared.

The claim requests `ReadWriteMany`, which is what decides whether it can
bind at all. `TENANT_PVC_STORAGE_CLASS` names the class; empty means the
cluster default and is only correct where that default is RWX-capable.
A ReadWriteOnce-only default (bare-metal `local-path` is the common
case) leaves the claim Pending, so the init pod never schedules, the Job
dies at its 30-minute deadline, and `TTLSecondsAfterFinished` deletes
the only evidence an hour later. Nothing in the row or the Job history
would then name the cause.

The requested size is a request, not a quota. The NFS subdir provisioner
creates a directory and copies the requested size into the PV's
capacity; it sets no filesystem limit on that directory, so a repo can
grow past its claim and fill the shared export unless the export
enforces its own limits. `tenant_repos.storage_quota_gb` is therefore a
scheduling quantity, not a hard cap.

Re-onboarding is the recovery path, and it does not take
already-exists at face value for the Job. A **running** init Job means
an onboarding is genuinely in flight and is left alone; a **finished**
one is deleted and replaced. The Job name is deterministic because the
complete callback's per-Job token is anchored to it, so treating a
finished Job as "already exists, nothing to do" made resync a silent
no-op for the hour the Job survived its TTL while the row went back to
`provisioning`.

The default branch is resolved once per onboarding through one
chain — `resolveOnboardingBranch` — and feeds both the row's
`default_branch` column and the init Job's `PR_BASE_REF`, alongside
`PR_OWNER` and `PR_REPO` (BOOP-394). The chain tries the install
payload's branch (webhook path), a GitHub fetch through the App's
installation client (admin and tenant-console paths), the row's
recorded `default_branch`, then `main`; every unresolved step warns
with the repo coordinates, so a fallback branch is distinguishable
from a resolved one in operator logs. The Job always receives a
concrete branch. The row write receives one only when the payload
or the GitHub fetch produced it: when the chain ends in a guess —
including when the row read itself fails — the write hands in the
empty value, the INSERT coerces it to `main`, and the
"empty means no change" COALESCE contract the tenant credential
columns use protects whatever a conflicting row already records.
The Job takes the installation id from the tenant's `github_app_id`.
Like a review Job, the init Job holds no App credential: the receiver
mints a narrowed installation token (`contents: read`, the one
repository) and mounts it as a 0400 file at `/secrets/github-token`,
written into a per-Job Secret with an `ownerReference` to the Job; no
installation token or private-key value enters the Job spec. Init mode
does not mount `boop-runner-config`, because it never reads the skill
registry.

At submitJob time the Lease serializes concurrent reviews of the same
repo; a contended submission is parked and acked 202 `queued` rather
than failing into GitHub redelivery (see "Lease contention queue"
above). The reconciler's terminal-Job pass releases it with a
compare-and-set on `holderIdentity`, preserving a newer live holder.
It finishes terminal reconciliation and Lease releases across the Job
list before dispatching any pending heads, including dispatches from
already-settled Jobs. Otherwise a follow-up can exhaust the tick waiting
on a terminal holder whose release has not run yet. Transient run lookup
failures warn and retry next tick; a pruned run stays at Debug.
A repo without a Lease (pre-BOOP-14) runs on the legacy EmptyDir work
volume.

The reconciler also walks onboarding. Every tick it reads the rows still
in `provisioning` (`ListProvisioningTenantRepos`) and classifies each by
its init Job: a terminal Job that never produced a `ready` row means the
complete callback never landed, and the row is marked `failed`
immediately; a missing Job means the attempt is gone, and the row is
marked `failed` once `provisioning_since` is older than a ten-minute
grace. A running Job is left alone however old the row is — a heavy LFS
clone is what the Job's deadline exists for. Before this pass a wedged
onboarding and a slow one were the same row: `provisioning`, an
in-flight badge, and no way to tell the difference once the Job was
TTL'd. The failure is logged at Warn with the repo coordinates, because
that line is the only record that outlives the Job. Resync starts a
fresh attempt from `failed`.

## Tenant pause + PriorityClass (BOOP-21)

Before submitting, the webhook checks the tenant's pause flag. A
paused tenant acks `rate_limited` with reason `tenant_paused` and no
Job is created; when the pause lookup cannot run (a store outage, or
the unresolved tenant that outage leaves behind), the gate refuses
fail-closed with reason `pause_unverified` and a detail naming the
outage. The submit path separately retains the monthly-budget
gate. The Job carries the tenant's
`boop-low`/`boop-medium`/`boop-high` PriorityClass
(`apps/k8s/base/priority-class.yaml`).

## Artifact presign and frozen-input retention (BOOP-18, #1007)

Three endpoints: `POST /api/runs/{id}/artifacts/presign` mints a PUT
URL with Object Lock retention (15 min TTL), `POST …/index` records
the artifact after the PUT, `GET …/presign-get` mints a 5-min GET URL.
Backed by RustFS (`RUSTFS_*` env, bootstrap-bucket Job in
`apps/k8s/base/rustfs/`); any unset credential surfaces as a 503 on
the endpoints, never a panic. All per-Job token gated. Tenant session
cookies do not authorize these runner endpoints.

### Retention policy for frozen review inputs (#1007)

The bucket's Compliance default is the retention floor for every
frozen input blob. The effective window is resolved once per object:

- the bucket default (`RUSTFS_BUCKET_RETENTION_DAYS`, 90 days unless
  the deployment configures otherwise);
- a tenant's `retention.artifact_days` may **extend** it, never
  shorten it;
- the runner's per-artifact `retention_days` may extend the
  tenant/bucket value for that object;
- every value is capped at the bootstrap Job's 1..3650 range.

A request below the floor is raised to the floor and logged, not
honoured. Compliance mode cannot shorten a lock after the PUT, so
accepting a shorter value would only misreport what the object's lock
actually is. The `retention_days` in the presign response is the
applied value, and the runner echoes it on the index POST so the
receiver records the object's real retain-until.

### Blob ledger and deletion

Every indexed artifact also writes a `blob_retention` row (migration
v59) in the same transaction as its `artifacts` row: tenant, run,
kind, key, digest, size, retain-until, and state. The row has no
foreign key to `runs` on purpose. Run history is pruned at 365 days,
but an object can still be inside its window, or a tenant can extend
it past that window; the sweep must still find it.

The receiver's retention tick deletes objects whose retain-until has
passed and flips the row to `tombstoned`. Object Lock requires
versioning, so a plain DELETE would only add a delete marker and leave
the retained bytes in place; the sweep streams the key's versions and
delete markers into a batched multi-object delete, removing each by
version id. A version still under lock comes back as a failed entry and
the whole row stays live. Tombstones
keep the metadata (tenant, run, kind, key, size, digest, deleted-at)
and never the bytes. Tombstones expire on the run-retention window (365
days by default). A failed delete (lock still in force, or RustFS
unreachable) leaves the row live, records the attempt, and retries next
tick; the ordering puts unattempted rows first so one permanently
failing object cannot starve the rest of the due queue. It never marks
an existing object deleted. The `artifacts` row is not removed when the object is:
the run detail keeps the metadata, and a raw read answers 404 once the
bytes are gone.

Tenant offboarding removes what Compliance already allows and leaves
the rest tracked for the sweep. The `tenant.offboard` audit row
records `deleted_blobs` and `pending_blob_expiry`; the latter counts
only blobs still inside their retain-until window, so an expired row
the sweep has not reached yet is not reported as locked. DB history
(runs, audit) still survives offboarding; #1007 changes only blob
deletion.

Identity is tenant/run-scoped. The key is not content-addressed and
`sha256` is metadata with no index and no dedupe, so another tenant
storing identical bytes is never discoverable from a digest or a
shared object. The index and presign-get routes also bind a key to the
run's `<tenant>/<owner>-<repo>/<job>/` prefix; a job token cannot mint
or record a key for another run or tenant.

For the normal runner path, an `artifacts` row records metadata after a
successful object PUT and index POST. The receiver trusts the runner's
size and digest as metadata, but it verifies the object exists in its
own bucket view (a HEAD against the indexed key) before recording the
row: a definitive miss answers 502 and records no row, and a failed
verification lookup answers 503 and records no row — both retryable,
since the PUT bytes are already stored and the runner's index retry
re-verifies the same key. Verification is skipped only when no
artifact client is configured, a state in which presign already 503s.
Existence at index time still does not guarantee later readability: an
object lost after indexing leaves an uploaded row whose raw read
answers 404, and the object-missing warn on that route names the
bucket so the operator can tell a backend divergence from later
storage loss.
The 2026-10-20 BOOP-168 board comment pinned the current storage issue
to three independent stores behind one service. BOOP-397, BOOP-398,
and BOOP-401 track the storage-side work; readability after indexing
remains unverified until that work lands and is observed.

The end-of-run ledger is a `telemetry` artifact. Its index POST carries
`index_entry_count`, the number of entries in the ledger, including
zero. When the field is present, the receiver logs the run id and count
at INFO after recording the row. Older runners omit the field and produce
no count log. A failed ledger upload or an open circuit breaker also
produces no count log.

### Freeze manifests and call ledgers (#1003)

Three job-token routes record what a review was given and what it spent:

- `POST /api/runs/{id}/manifests` — one row per `(run, kind)`, where
  `kind` is `input` or `configuration`. The body carries the canonical
  manifest's SHA-256, the object key (empty when the upload failed), the
  size, the entry count, and the runner's read-back `verified`/`missing`
  result. The row is written either way: `blob_verified = true` means the
  object was read back and matched, and `blob_missing = true` is the
  explicit failed-recording signal. A manifest upload uses the existing
  artifact presign path with kind `manifest`, so the object is
  content-addressed by its digest.
- `POST /api/runs/{id}/model-calls` — the model ledger. Each row carries
  the stage and scope, model, the request/response filenames, both
  digests, and `request_missing` / `response_missing`. The digests are the
  runner's local hashes of the bytes it intended to store; the missing
  flags say whether the artifact upload actually landed. `(run_id,
call_id)` is unique, so an at-least-once delivery upserts.
- `POST /api/runs/{id}/tool-calls` — the tool ledger, with `args_sha256`,
  `output_sha256`, `output_filename`, `missing_bytes`, and `exit_code`.

Neither an upload failure nor a digest mismatch makes the POST fail: the
row is the record of the failure. Invalid digests (not 64 lowercase hex
characters), an unknown manifest kind, an unsafe object key, and a
missing `call_id`/`stage`/`tool` are 400. The three lists appear on
`GET /api/admin/runs/{id}` as `manifests`, `model_calls`, and `tool_calls`
(always arrays, never null); they are platform-admin only, like the rest
of the run-detail aggregation. They live in `run_input_manifests`,
`run_model_calls`, and `run_tool_calls` (schema v56), all cascading from
the run row.

### Attempt lineage and comparison (#1006)

`run_attempts` gains `source_run_id`, `source_attempt`, `model` and
`provider`. A new attempt after a terminal one records the previous
attempt as its source, and the acquisition response includes the source
attempt's digests and provider/model alongside the target's.

Four job-token routes serve the comparison:

- `GET /api/runs/{id}/attempts` — the attempt lineage, oldest first.
- `GET /api/runs/{id}/attempts/{attempt}/findings` — the findings
  snapshot taken when that attempt finished. An attempt with no snapshot
  returns an empty list, never a 404 that would read as "no findings".
- `POST /api/runs/{id}/attempts/{attempt}/comparison` — the runner's
  report: `{source_run_id, source_attempt, report}`. The report must be
  valid JSON; the row is keyed by `(run_id, target_attempt)` so a retry
  upserts.
- The admin run detail adds `attempts` and `attempt_comparisons`, always
  arrays and never null, next to the existing diagnostics.

The snapshot is taken twice on the safe path — when an attempt finishes,
and again when the next attempt starts — with `ON CONFLICT` keeping the
first copy. That second write matters because a runner can start the next
attempt before its terminal status reaches the receiver: the comparison
must still see what the source produced.

### Tenant summary and raw artifact boundary

Raw artifact reads are platform-admin only. The former tenant artifact
list and every descendant of
`/api/tenants/{id}/runs/{runID}/artifacts` return unconditional 404,
including kind/id downloads and presign aliases. The admin byte route
`GET /api/admin/runs/{id}/artifacts/{artifactId}/raw` is unchanged.

`GET /api/tenants/{id}/runs/{runID}/summary` requires a session and live
tenant membership. It checks run ownership with `assertRunInTenant`
and reads `GetPRSummary(runID)`, never the PR's latest summary.
Cross-tenant runs and missing summaries return 404. Store failures,
malformed JSON columns, and out-of-bounds data return generic 500
responses, not empty summaries. The response uses `Cache-Control: no-store`.

The `TenantRunSummary` projection contains `run_id`, `head_sha`,
`verdict`, optional `classification` (`type`, `confidence`, `degraded`),
`narrative`, `lenses` (`run`, `failed`, `skipped`),
`findings_by_severity`, optional `files_touched`, `coverage_gaps`, and
`failed_experts` with names only. It excludes storage keys, prompts,
raw expert errors, and unknown JSON fields. Absent `files_touched`
means scope is unknown; an empty array means no files changed.

The projection parses at most 256 KiB of stored input. Narrative is
limited to 64 KiB; each lens list, coverage list, and failed-expert
list has at most 128 entries. File lists have at most 2,048 entries.
Names are bounded identifiers, file paths are at most 512 bytes, and
coverage entries are at most 2,048 bytes. Severity counts accept only
the current and legacy severity names, from zero through 1,000,000.
Bounds use bytes and reject oversized data rather than truncate it.

Failed-expert summaries and narrator-error fallback narratives use
neutral prose because the runner can embed raw exceptions there.
Expert skip coverage entries also withhold diagnostic reasons.
Credential-shaped prose is redacted as defense in depth. This is not
a general secret detector and does not make arbitrary model output
safe for publication.

### Tenant execution event detail

`GET /api/tenants/{id}/runs/{runID}/events/{spanID}/detail` requires a
session and live tenant membership, and scopes the run with
`assertRunInTenant`. It answers one span's curated detail.

The lookup is exact. The span's transitions carry the artifact
identifier the runner recorded; the detail resolves that one reference
against this run's artifacts, requiring the same run, kind, filename,
stage, and scope. A span with several different references, a span
whose transitions disagree, or a reference that matches more than one
row is withheld. Nothing is resolved by filename guess or timestamp.

The response is `TenantRunEventDetail`: the span id, a state, and
allowlisted text fields. The state is `available`, `pending`,
`unavailable`, or `withheld`. A live span with no artifact yet is
`pending`; a finished span with no artifact is `unavailable`; an
unreadable, oversized, ambiguous, or unsafe object is `withheld`.

The allowlist covers the model response's text and reasoning, or the
tool invocation's arguments, stdout, stderr, and exit code. Prompts,
system messages, raw error envelopes, storage keys, and signed URLs are
never returned. Objects are read under a 512 KiB cap, each text field
under 16 KiB, and credential-shaped text is withheld in full.

## Retention, backup, and background loops

Started in main.go, all env-tunable:

- **Retention loop** (QUB-101): prunes runs/telemetry per `DB_RETENTION`,
  cleans on `DB_CLEANUP_INTERVAL`, incremental vacuum on
  `DB_VACUUM_INTERVAL`. Since #1007 the same tick is the blob sweep:
  objects past their Compliance retain-until are deleted and their
  `blob_retention` rows become tombstones.
- **Backup loop** (QUB-101): one `VACUUM INTO` per `BACKUP_EVERY` into
  `BACKUP_DIR` (`/backups`, separate PVC), keeping `BACKUP_KEEP` files.
- **Job reconciler** (QUB-108): backfills `failure_class` on terminal
  Jobs, releases Leases, marks orphaned runs (`MarkOrphanedRuns`, 1h
  grace matching the Job TTL). A terminal Job whose concerns are all
  closed leaves the walk until its identity leaves the namespace; only
  the BOOP-303 pending-head dispatch keeps firing for it. A pod that is
  gone (or never reaches a terminal state) past a short grace measured
  from the Job's termination closes the class concern — the class is
  unknowable — instead of keeping the Job in the walk for its whole TTL.
- **IngressRoute controller** (BOOP-22): see
  [Webhook routing](#webhook-routing-slug--legacy-boop-240).
- **Installations poller**: refreshes the `installations` cache.

## Homelab tenant seed (BOOP-12)

On a fresh database (`BOOP_HOMELAB_TENANT_ID` set, tenants table
empty) the receiver seeds the homelab tenant: `WEBHOOK_SECRET` is
KMS-encrypted into `webhook_secret_enc`, the plan resolves through
`PlanSpecFor` (default Power Solo; `BOOP_HOMELAB_PLAN`/
`BOOP_HOMELAB_PRIORITY_CLASS` override), and a default tenant config
row is written. Idempotent; a no-op on a non-empty tenants table.

## See also

- [architecture.md](./architecture.md) — system-level flow.
- [webhook-contract.md](./webhook-contract.md) — request grammar, dedup
  edge cases, status thread semantics.
- [deployment.md](./deployment.md) — how this gets deployed.
- [secrets.md](./secrets.md) — credential sourcing.

## Tenant-detail admin mirrors (BOOP-43)

`GET /api/admin/tenants/{id}` (summary), `/runs`, `/prs`,
`/reports/by-{model,skill,user,repo}`, `/audit`, `/kpis`
reuse the tenant handlers VERBATIM behind
RequirePlatformAdmin instead of RequireTenantRole — the
admin session has no tenant membership, so the member gate
cannot admit it (same handler, different gate; the thin-
mirror rule keeps BOOP-47's Postgres move on one code
path). The audit mirror uses the widened store read
(`ListAuditEventsForTenantAdmin`): events TARGETING the
tenant (admin overrides, pause / offboard) render next to
the members' actions. `GET /api/admin/tenants/{id}/repos` +
`/members` are new read-only mirrors; `DELETE
/api/admin/tenants/{id}` offboards (IngressRoute + PVC +
Lease deletes, `tenant.offboard` audit, 409 while runs are
in flight). A tenant pause now acks the webhook path with
the rate_limited class (`status: tenant_paused`, matching
the submitJob path); an offboarded tenant's webhooks ack
`ignored / tenant offboarded` after HMAC verify.
