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

`make test` runs the full suite — **about 1 m 20 s** wall clock
locally after BOOP-497 (8 m 16 s before it); the CI
`build-receiver` test job measured **2 m 10 s–2 m 39 s** over repeated
runs on 2026-11-05, with `go test` itself a stable 93–96 s
(9 m48 s before the fix). The old cost was structural: every
store-backed test opened its own per-test Postgres schema and
re-ran the whole migration chain (v1..`currentSchemaVersion`), so
the suite got slower with every landed migration.

Each test now gets its own database cloned from a template that is
migrated once per test process (`internal/store/pgtest`), dropped on
cleanup. The chain runs once per package, not once per test. It
requires a Postgres at `BOOP_TEST_DATABASE_URL` whose role can
`CREATEDB` — tests fail fast without it (CI provides a
`postgres:16-alpine` service container; locally a disposable
container on a non-dev port works):

```
docker run -d --name boop-testdb -e POSTGRES_USER=boop \
  -e POSTGRES_PASSWORD=boop -e POSTGRES_DB=boop -p 5433:5432 \
  postgres:16-alpine
export BOOP_TEST_DATABASE_URL='postgres://boop:boop@localhost:5433/boop?sslmode=disable'
```

Do not reach for the full suite while iterating — run targeted
first:

```
go test ./internal/store/ -run 'TestBOOP372' -count=1   # one ticket's tests: seconds
go test ./internal/store/ ./internal/webhook/ -count=1  # the packages touched: minutes
```

- Iterate on a narrow `-run` pattern in the package under change;
  a single test class runs in seconds. `go vet ./...` is cheap —
  run it alongside.
- Before pushing: the full suite of every package your change
  touches.
- Whole `make test` when the change crosses packages — a
  migration touches every store-backed test, and webhook handler
  changes exercise the store through their fixtures.

### Shared database test scheduling (BOOP-487)

Serialize **all database-backed receiver test commands** that use the
same Postgres instance, across sessions and worktrees. This includes
focused `go test -run` commands, package tests, and full `make test`
runs. Per-test clones isolate data, not Postgres capacity: each test
creates and drops a database and opens its own connection pool.
Separate worktrees, clones, or database names on that instance do not
remove this rule. It does not change Go's package or test parallelism
inside one command. `go vet` and checks that do not use Postgres can
run alongside it.

Run every such command through the checked-in `receiver-test` shim
(`tools/receiver-test`, also symlinked at the repository root). It
takes the shared lock, runs the command, and prints the result line
described below. Agent shells start fresh for every call, so put the
shim on `PATH` in the same shell that runs it:

```sh
# From the repository root, in one shell/tool invocation:
export PATH="$PWD/tools:$PATH"
receiver-test make -C apps/receiver test
```

```sh
# From apps/receiver, in a separate shell/tool invocation:
export PATH="<repository root>/tools:$PATH"
receiver-test go test ./internal/store/ -run 'TestBOOP372' -count=1
```

The shim resolves the repository from its own location, so the lock
does not depend on the caller's working directory, and the two
invocations above also work from the other directory: when the
relative path a caller names does not exist from the caller's
directory but does at the repository root or in `apps/receiver`, the
shim runs the child where it resolves. The lock is one absolute path
for every checkout on the host (`boop-receiver-test-<uid>.lock` in
the system temp directory, overridable with
`BOOP_RECEIVER_TEST_LOCK_FILE`), held with a process-held OS flock
for the whole child run and released when the holder exits. Never
delete a lock file to bypass a holder: that can let two commands run
under different locks. On cancellation or a crash, confirm the test
processes have stopped before granting the next turn.

Before taking the lock, the shim preflights
`BOOP_TEST_DATABASE_URL` when it is set: it connects to the DSN's
host:port and never prints userinfo or credentials. An unreachable
database is an environment failure, reported distinctly from a test
failure: the shim exits `125`, does not run the child, and the result
line names the unreachable endpoint in `wrapper_error` and in
`database_unreachable`. A missing database and a queued, cancelled,
or skipped run are likewise not passes, even if a test command exits
zero. When the variable is unset the preflight is skipped and the
shim says so on stderr (`database preflight skipped`), so a skipped
preflight does not read as a passed one.

Use the shim's `RECEIVER_TEST_RESULT` line for queue wait, execution
time, child exit code or signal, and wrapper errors, not the total
duration of the shim process. The line is one JSON object with
`schema_version` 1 and the fields `queue_wait_seconds`,
`execution_seconds`, `child_exit_code`, `child_signal`, and
`wrapper_error`; `database_unreachable` is null except when the
preflight connects and fails (a DSN parse failure leaves it null
with `wrapper_error` set). See the
[output contract](../../.opencode/skills/boop-orchestrator/SKILL.md#receiver-lock-wrapper-output).
Without a wrapper error the shim exits with the child's exit code, or
`128 + child_signal`; a wrapper failure exits `125`. A non-null
`wrapper_error` means incomplete validation even if the child exited
zero, and a missing result line is incomplete validation, not an
inferred result. Report the exact command and the remaining checks.
While queued, continue editing, reviewing, or running non-database
checks. Do not start an unlocked retry or another Postgres instance.
A queued command is waiting, not stalled.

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

The per-Job HMAC secret (`BOOP_JOB_TOKEN_SECRET`, BOOP-13)
and the session JWT secret (`BOOP_SESSION_JWT_SECRET`,
BOOP-23/BOOP-24) are required for the receiver to boot;
both can be generated with `openssl rand -hex 32`.

The tenant OAuth flow (BOOP-24) builds its `redirect_uri` from
`PUBLIC_API_URL` when set (`<base>/auth/callback`); the value
must match the `https://app.booppr.com/auth/callback` callback
URL registered on the BoopPr GitHub App. When unset the
receiver derives it from the request host, honouring
`X-Forwarded-Proto`. One static callback serves every tenant —
the slug rides the `boop_oauth_tenant` cookie, not the path
(BOOP-86).

The platform-admin sign-in flow (BOOP-87) is a separate pair of
routes on the admin origin. Its `redirect_uri` comes from
`BOOP_ADMIN_UI_URL` (`<base>/auth/admin/callback`), never from
`PUBLIC_API_URL` — the admin console runs on
`admin.booppr.com` and proxies `/auth/*` to this receiver
same-origin, so the UI origin is the registered callback. The
admin callback path stays `/auth/admin/callback`: both console
origins reach this same receiver, so the path is what selects
`AdminCallback` over the tenant `Callback` on `/auth/callback`.
The registered value is `auth.AdminCallbackPath`, the same
constant `main.go` registers on the mux. The
flow uses the same platform GitHub OAuth credentials the signup
install path reads (`BOOP_PLATFORM_OAUTH_CLIENT_ID` /
`_SECRET`), and admission is ownership of the `qubitquilt` org
— there is no IdP and no `platform_admins` row to seed.

The platform-admin surface (`/api/admin/*`, BOOP-25) is
gated on `BOOP_PLATFORM_ADMIN_IDS` — a comma-separated list
of GitHub user ids that get the `platform_admin` claim at
JWT mint. Unset, the admin surface 403s every caller.

## Endpoints

- `POST /webhook/{slug}` — per-tenant webhook entry point (BOOP-22). The Traefik IngressRoute the receiver emits routes `<Host>/webhook/<slug>` here; the slug is the tenant id and HMAC verify uses the tenant's encrypted secret. Handles `pull_request`, `issue_comment`, and the App-management events `installation` / `installation_repositories` (BOOP-23).
- `POST /webhook/legacy` — legacy single-App webhook entry point. Reserved for the BOOP-22 → BOOP-23 migration window; BOOP-23 drops it once every tenant has migrated.
- `GET /health` — liveness/readiness
- `GET /api/version` — unauthenticated build version and commit stamps (`VERSION` / `COMMIT` build args; also stamped onto `/health?deep=1` and the admin system-health body)
- `GET /auth/tenant/{slug}/login` — start the GitHub OAuth user flow for the tenant (BOOP-24). Seeds the CSRF nonce cookie plus the `boop_oauth_tenant` slug cookie, and redirects to GitHub's authorize endpoint with the per-tenant App's `client_id`.
- `GET /auth/callback` (`auth.TenantCallbackPath`) — GitHub's OAuth redirect target, static for every tenant (BOOP-24 + BOOP-86). Reads the tenant back out of the slug cookie, exchanges the code via the KMS-decrypted `client_secret`, verifies the `tenant_memberships` row (403 page for non-members), and issues the `boop_session` cookie (HttpOnly / Secure / SameSite=Strict, 24h HS256 JWT). The path is a constant because `main.go` registers it and `redirectURI` builds the `redirect_uri` from it — the same guard the admin routes use, after a bug where the admin `redirect_uri` pointed at this path and every admin sign-in 400'd.
- `GET /auth/admin/login` — start the platform-admin GitHub OAuth flow (BOOP-87). Seeds the admin state cookie and redirects to GitHub with the platform App's `client_id` and the admin-origin `redirect_uri`.
- `GET /auth/admin/callback` — the admin callback (BOOP-87). Exchanges the code, requires ownership of the `qubitquilt` org (403 page otherwise), and issues the `boop_admin_session` cookie signed with `BOOP_ADMIN_SESSION_JWT_SECRET`.
- `POST /auth/admin/logout` — revoke the admin session's `jti` and clear the admin cookie.
- `POST /auth/logout` — clear the session cookie and revoke the JWT's `jti` in the in-memory revocation list (BOOP-24). POST-only.
- `GET /api/me` — the verified session claims, behind `RequireSession` (BOOP-24 exit criterion). 401 without a valid `boop_session` cookie.
- `GET /api/tenants/{id}` — tenant summary + plan limits (BOOP-25 / BOOP-26, member role). Behind `RequireSession` + `RequireTenantRole`: a non-member gets 403 whether or not the tenant exists. The `plan_limits` block is what the billing page (BOOP-42) renders; the limits themselves come from the plan ladder (`internal/store/pricing.go`, documented in `docs/pricing.md`).
- `GET /api/tenants/{id}/config` — full `tenant_config` row (BOOP-30). Behind `RequireSession` + `RequireTenantRole(admin)`; an unknown tenant 403 and a missing row 404. The fields are the per-tenant persona, models, budget, runner image/resources, retention, allowlist, custom lenses.
- `PATCH /api/tenants/{id}/config/{field}` — single-field update (BOOP-30). Behind `RequireTenantRole(admin)`. Validates against `internal/tenantconfig.Schema`; an invalid `budget.on_cap_behavior`, an unknown key, or a bad type returns 422 with the field + reason in the body. Each successful write lands an `audit_events` row (`config.<field>.update`) carrying the actor (from JWT claims), the RFC 6902 diff, and the request IP.
- `GET /api/tenants/{id}/runs` — tenant-scoped run list (BOOP-25, member role). Same response shape as `GET /api/runs`.
- `GET /api/tenants/{id}/runs/{runID}/fix-prompt` + `GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/fix-prompt` — the agent fix prompts (BOOP-481, member role). One pure renderer (`internal/webhook/fix_prompt.go`) turns a run's findings — or the PR's `pr_findings` across runs — into the instructional prompt a coding agent works from; the response echoes the applied filter and coverage counts. Filter grammar in [docs/receiver.md](../../docs/receiver.md).
- `GET /api/admin/metrics` — platform-wide counts (BOOP-25). Behind `RequirePlatformAdmin`: requires the `platform_admin` claim from `BOOP_PLATFORM_ADMIN_IDS`.
- `GET /api/admin/runs` + `GET /api/admin/runs/{id}` — the cross-tenant runs read surface (BOOP-132): every run with its telemetry; the detail adds the stage waterfall, per-skill telemetry, artifacts, lineage, and the `stats` block (BOOP-134). Platform-admin gated.
- `GET /api/admin/runs/{id}/logs` — presigned GET for the persisted run log (BOOP-137). 409 while the run is still in flight.
- `GET /api/admin/runs/{id}/logs/stream` — SSE relay of the running Job's container log (BOOP-138). Platform-admin gated.
- `GET /api/admin/system/health` — the system-health aggregation (BOOP-140). Platform-admin gated.
- `POST /api/admin/runs/{id}/rerun` / `POST /api/admin/runs/{id}/cancel` — the operator controls (BOOP-142 / BOOP-143): confirm + reason, audited.
- `GET /api/reviews` — snapshot of in-flight and recent review Jobs (platform-admin gated since BOOP-144)
- `GET /api/installations` — GitHub App installations (data layer; platform-admin gated since BOOP-144)
- `GET /api/runs` — paginated run history (data layer; platform-admin gated since BOOP-144)
- `GET /api/stats` — stats aggregations (data layer; platform-admin gated since BOOP-144)
- `POST /api/runs/{id}/telemetry` — runner reports final token + cost
- `GET /api/runs/{id}/learnings` + `POST /api/runs/{id}/learnings` — the repo-scoped knowledge document (BOOP-299). One path, two methods; there is no `prior-findings` / `prior_findings` underscore trap here. Job-token gated, and the `(tenant, owner, repo)` key comes from the run row rather than the body. GET 404s until the repo has a document; POST takes `{body, base_revision}` and 409s on a stale revision so a concurrent run's curation wins instead of being overwritten.
- `POST /api/runs/{id}/knowledge` — record one learning-runner knowledge entry under a confirmed theme (BOOP-575). Job-token gated and restricted to `learning`-profile runs; the store refuses entries with no run behind them, under an unconfirmed theme, with an unattributed impact claim, or with goal progress against a goal carrying no criteria.
- `GET /api/tenants/{id}/themes/{themeId}/knowledge` — the theme's knowledge entries with provenance, newest first (member role; BOOP-575).
- `POST /api/runs/{id}/status` — runner reports lifecycle transitions
- `POST /api/tenants/{id}/plans/{planId}/approve` — tenant approval of a grouped plan (BOOP-574; session + tenant-admin role). Records actor + time (`ready` -> `approved`); coder dispatch naming the plan refuses fail-closed until this lands.
- `POST /api/runs/{id}/merge-record` — coding-foreman run reports one merge attempt (BOOP-556 receiver half; job-token, `coding-foreman` profile only). A protection refusal halts the plan.
- `GET /api/tenants/{id}/runs/{runID}/acceptance-results`, `GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results`, `GET /api/tenants/{id}/goals/{goalId}/acceptance-results`, `GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records` — member-gated tenant reads projecting the durable verdicts and merge attempts (BOOP-556).
- `POST /api/runs/{id}/foreman-slice-result` — coding-foreman slice Job reports its outcome to the durable foreman workflow (job-token, `coding-foreman` profile only).

The data-layer endpoints need `BOOP_DATABASE_URL` (a Postgres DSN;
BOOP-47). Locally: `make dev-db`, then
`export BOOP_DATABASE_URL='postgres://boop:boop@localhost:5432/boop?sslmode=disable'`.
All of them — including the legacy reads and the rerun pair —
are platform-admin gated (session + `platform_admin` claim,
BOOP-144). See
[docs/receiver.md](../../docs/receiver.md) for the full contract.

## Smoke

```
make smoke   # tenant + run + feedback round-trip against the dev DB
```
