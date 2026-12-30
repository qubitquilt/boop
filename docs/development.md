# Development

Local dev workflow for the receiver, runner, and skill edits.

See also: [receiver.md](./receiver.md), [runner.md](./runner.md),
[deployment.md](./deployment.md), [secrets.md](./secrets.md).

## Web apps (`apps/web-*`, `packages/*`) — BOOP-34/BOOP-35

The Next.js UIs live in a pnpm workspace managed by Turborepo from the
repo root. **pnpm is the installer for the web workspace** — do not run
`bun install` at the root. `apps/runner` stays a standalone bun package
with its own `bun.lock`; `packages/api-client` has no lockfile of its own
anymore (pnpm manages it; `bun x` commands inside it don't read one).

```sh
pnpm install                     # from the repo root
pnpm dev                         # turbo: web-site on :3003, web-admin on :3001, web-tenant on :3002
pnpm build                       # standalone bundles in apps/web-*/.next/standalone
pnpm typecheck && pnpm lint && pnpm test
pnpm test:e2e                    # CodeceptJS against the three surfaces
```

> **Never run `pnpm build` while `pnpm dev` is up.** Both write the

> **Never run `pnpm build` while `pnpm dev` is up.** Both write the
> same `apps/web-*/.next` directory. The production build replaces the
> dev server's assets on disk while the dev server keeps serving HTML
> that points at the dev-time paths, so `/_next/static/css/...`
> starts 404ing and the page renders completely unstyled — Times New
> Roman, black on white, default blue links, every
> `var(--boop-*)` custom property unresolved. The DOM still has all
> its inline styles, which makes it look like a CSS bug rather than a
> stale-build one.
>
> Recovery: stop the dev server, `rm -rf apps/web-{site,admin,tenant}/.next`,
> restart. Check `curl -o /dev/null -w '%{http_code}' <the css href>`
> if a page looks unstyled.

#### E2E suite (`e2e-codecept/`)

CodeceptJS drives the three surfaces against the **real** `pnpm dev`
workspace, with Playwright as its browser engine, so a failure is a real
rendering failure rather than a fixture artifact. Two things make it
self-contained:

1. **`e2e/mock-receiver.mjs`** starts a real listener that stands in for
   the Go receiver on :8080. Both consoles read it two ways — the
   browser through the same-origin `/api/*` rewrite, and the RSC layer
   directly during SSR — so it has to be a real listener. (A
   browser-level route mock only covers the browser side and silently
   404s everything else.) The entrypoint is thin: the route table lives
   in `e2e/mock/routes.mjs`, the response bodies in
   `e2e/mock/fixtures/{system,tenant,admin}.mjs`, and the stateful
   reads/writes in `e2e/mock/handlers/`.
2. **Minted session JWTs.** `e2e-codecept/support.js` signs cookies with
   the same HS256 secrets the middleware verifies, carrying the claims it
   checks (`platform_admin` for the admin app, `tenants[]` for the
   tenant app). No IdP, no cluster.

```sh
pnpm exec playwright install chromium   # once
pnpm test:e2e                           # headless
pnpm test:e2e -- --grep "icon rail"     # one test or feature by name
pnpm test:e2e -- --steps                # print every step
```

CodeceptJS starts both services itself via `webServer` in
`e2e-codecept/codecept.conf.js` — an array, so the mock receiver and
`pnpm dev:e2e` are started in order and stopped (process trees included)
on every exit path. **Do not start `pnpm dev` first** — it will reuse the
running server, which lacks the two JWT secrets and fails every
authenticated test at the login redirect. Run `pnpm test:e2e` from a cold
checkout.

`dev:e2e` (not `dev`) is the script the config boots. It sets
`BOOP_ADMIN_SESSION_JWT_SECRET` and `BOOP_SESSION_JWT_SECRET`. Those
must also be declared in `turbo.json` under the `dev` task's `env`
array — Turbo 2 defaults to strict env mode and silently strips
undeclared vars, which makes every middleware fail closed with no
error anywhere. **If you add a `BOOP_*` var, add it to that array.**

**Decisions (Jev).** The `Decision` helper adds intent assertions
(`I.decide([...])`) alongside the exact locators, evaluated by the
Decisions API the runner already uses. It defaults to `skip` with no
`OPENROUTER_API_KEY` and `report` when one is present (override with
`E2E_DECISION_MODE=assert|report|skip`). CI runs keyless, so decisions
never make a model call there; wiring a key into the e2e job is its own
decision (cost, and fork PRs get no key).

Suites:

| File                          | Covers                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `styling_test.js`             | Every surface is actually styled: the stylesheet resolves, tokens resolve, Atkinson Hyperlegible is applied, the dark canvas is painted, no console errors. The suite also flips each surface to the light theme and back, and checks the choice survives a reload. This suite exists because of the stale-build incident above.                                                                                            |
| `responsive_test.js`          | No page scrolls sideways at 390 / 768 / 1440 (including authenticated admin and tenant routes on phone); the sidebar collapses to the 60px rail on tablet (641–900px) and switches to the fixed bottom nav + topbar drawer on phone (<=640px); the mobile workspace switcher and run inspector drawer work; the marketing site is centered and the console panes favor the left; nothing renders under the 11px type floor. |
| `pwa_test.js`                 | Both consoles expose valid standalone manifests, PNG icons (any + maskable + Apple touch), `viewport-fit=cover`, strict `/sw.js` headers, standalone `/offline` fallback, and dynamic `theme-color` syncing across light/dark toggles.                                                                                                                                                                                      |
| `site_test.js`                | The marketing site's content and nav targets, the signup funnel's install handoff and all four of its states, and both sign-in entries' branching states.                                                                                                                                                                                                                                                                   |
| `admin_test.js`               | The admin gate, nav routing + active state, every gated page, the runs surface, the log viewer, the operator controls, and the system/metrics pages. (BOOP-133/139/141/142/143)                                                                                                                                                                                                                                             |
| `admin_pages_test.js`         | The tenant-detail header, every tab, the config override flow, the danger zone, retrospectives, the platform settings trio, and the Metrics / Audit / Billing content.                                                                                                                                                                                                                                                      |
| `admin_operations_test.js`    | The runs filter controls, the metrics range explorer and failure classes, feature-flag filtering / creation / toggle / delete, the tenant-detail mirror tabs, a missing tenant's load error, and the settings index.                                                                                                                                                                                                        |
| `admin_feature_flags_test.js` | The admin feature-flag views: the assignments table identifies every row, filters, and the unknown-key marker. (BOOP-354)                                                                                                                                                                                                                                                                                                   |
| `auth_test.js`                | Crafted sessions against both gates: missing, expired, and wrong-secret claims; tenant scope; a member role blocked from settings; and a receiver outage failing closed with 503.                                                                                                                                                                                                                                           |
| `tenant_test.js`              | The tenant gate, the shell, every tenant page, the runs index, PR detail, run-detail tabs, and the rail collapse.                                                                                                                                                                                                                                                                                                           |
| `tenant_pages_test.js`        | The dashboard KPIs, billing, all four report dimensions, the audit filter, the PR feed and its status filter, and every run-detail tab.                                                                                                                                                                                                                                                                                     |
| `tenant_settings_test.js`     | The settings index and every section: budget, models, persona, runner, setup, secrets, repos, and members — including each save and validation path.                                                                                                                                                                                                                                                                        |
| `tenant_flows_test.js`        | The audit event dialog and empty filter, the secret replace write, repo resync / removal confirmations, a member role change, and the disabled sample-PR action.                                                                                                                                                                                                                                                            |
| `tenant_lenses_test.js`       | The custom lens editor: fractional temperatures survive keystroke-by-keystroke typing, a non-numeric value is kept then rejected on save, a failed load disables the editor instead of allowing an overwrite. (BOOP-341)                                                                                                                                                                                                    |

Adding a page to cover: add a `Scenario` (or extend a `for (const path
of [...])` list) in the matching file. Adding a receiver fixture: put the
response body in the matching `e2e/mock/fixtures/{system,tenant,admin}.mjs`
module and add its path to `ROUTES` in `e2e/mock/routes.mjs`; a write or a
stateful read goes in `e2e/mock/handlers/`. Shapes come from the generated
types in `packages/api-client/src/types.gen.ts` — if a page 500s in tests
and not in the browser, the fixture is missing a field, and the right
fix is the fixture, not a looser assertion.

`node --test` runs `guard-ports.test.mjs`, `support.test.mjs`, and
`mock-server.test.mjs` before CodeceptJS. The last one boots the mock on an
ephemeral port and pins the route table, the filtered fixtures, the write
handlers, and the live-stream state transition, so a split that drops or
misroutes a fixture fails in under a second instead of timing out on the
first browser navigation.

CI runs it on `boop-runner-set` like every other workflow here. That
runner is a k8s pod — arm64, ubuntu base — and its image bakes
Chromium's system libraries in (BOOP-365, `homelab-infra`
`apps/dev-tools/github-runner/Dockerfile`), so the job no longer runs
`playwright install-deps` on every pass; that step cost ~26 s and
~120 MB per run. Browsers and the pnpm store are cached through
`actions/cache` ([CI caching](#ci-caching) below): exact-key restores
come from the CI cache server, and the browser download still
dominates a cold job.

**Watch for port collisions on the first runs.** The suite binds
:3001, :3002, :3003, and :8080. Each Actions runner runs one job at a
time, so this is fine unless two runner pods share a network
namespace (`hostNetwork: true`). If you see a `webServer` timeout on
concurrent PRs, that is the cause — the fix is the pod spec, not the
config.

Failure screenshots land under `e2e-codecept/output/` and are uploaded as
a workflow artifact. Playwright traces are off: CodeceptJS 4.2.1 starts
tracing on the first context only and calls `tracing.stop()` on every
later per-test context, which Playwright 1.63 answers with a late
"handle was not bound in the connection" error. Re-enable `trace` in
`codecept.conf.js` with a CodeceptJS upgrade. The runner pods do not
ship the GitHub CLI, so `gh` is not an option for surfacing failures
(same constraint `api-drift.yaml` documents).

#### CI caching

The runners that execute this repo's workflows are the falcondev fork
of the official Actions runner (`ghcr.io/falcondev-oss/actions-runner`,
digest-pinned in homelab-infra's
`apps/dev-tools/github-runner/overlays/pugquilt/`, kept current by the
`bump-fork-runner` workflow there). The fork exists for one knob: the
official runner overwrites `ACTIONS_RESULTS_URL` from the registration
payload at job setup, so it cannot be pointed at a self-hosted cache
server; the fork skips that overwrite when
`CUSTOM_ACTIONS_RESULTS_URL` is set. It points at
`http://gha-cache-server.ci-cache.svc:3000/` — the in-cluster
[CI cache server](./infrastructure.md) whose payloads live on
NFS (SQLite metadata stays on local-path; SQLite on NFS corrupts).

Consequences worth knowing before you touch a workflow:

- `setup-go` and `setup-bun` keep caching through `actions/cache`
  internally — those hits come from the CI cache server now, with no
  workflow change. Do not "optimize" them away.
- The explicit `actions/cache` steps for the pnpm store and the
  Playwright browsers were retired by BOOP-351 and restored by
  BOOP-355 (`e2e.yaml` and the three `build-web-*` checks jobs). The
  store keys on the lockfile; the browsers key on the resolved
  Playwright version, so an unrelated dependency bump keeps its
  browser hit. Exact-key restores come from the CI cache server. After a
  change to the key's input, the prefix restore serves the previous
  tree and the delta — the changed packages or the new browser —
  still comes from the registry or CDN on that run.
- `prune-action-cache` is gone for the same reason — the server does
  its own GC (30-day age, 200 GiB LRU cap).
- The decisive health check is the server's `/metrics`:
  `cache_requests_total` must move during a job. If it stays at 0, the
  runner override is inert (upstream falcondev issue #265 shipped four
  releases like that, silently) and caching has fallen back to GitHub.

#### Public site (`apps/web-site`, :3003)

The booppr.com landing page. Pure static content — no auth, no API
proxy, no env vars. One route, `/`. Implements
[design/landing.md](./design/landing.md) with the tokens from
[design/styleguide.md](./design/styleguide.md); it imports
`@boop/ui/tokens.css` and its own `globals.css` layers the site rules
on top. Mascot art is copied into `apps/web-site/public/assets/` from
`docs/design/assets/` (registry in styleguide §1.1) — every state as a
600px WebP derivative, with a PNG fallback for the two that ship
(`boop-default`, `boop-popup`). The square
`boop-mark.png` in the nav lockup ships from
`apps/web-site/public/`. Links to the funnel point at
`app.booppr.com` (`src/components/site.ts`) — no signup flow lives in
this app.

- Standalone smoke (BOOP-34 D5):
  `node apps/web-admin/.next/standalone/apps/web-admin/server.js` (set
  `PORT` to change ports) and curl it.
- The site image builds the workspace packages in, so `pnpm-lock.yaml`
  and `packages/ui/tokens.css` both have to be present in the build
  context. CI rebuilds the image on `packages/ui/**` changes; the
  Dockerfile copies the workspace packages and declares `@boop/ui` as a
  dependency so the token import resolves.

All three apps carry the dark + lavender surface from
`@boop/ui/tokens.css`. Both console apps mount the `AppShell`
primitive at the root; `packages/ui/src/app-shell/` owns the 234px
sidebar and the 59px topbar.

#### Admin sign-in local dev (BOOP-87)

The admin UI's data path is a same-origin proxy: both apps
rewrite `/api/*` and `/auth/*` to the receiver
(`BOOP_API_PROXY_URL` in `next.config.mjs`, default
`http://localhost:8080`). Two env vars run the pair:

```sh
# terminal 1 — the receiver
BOOP_ADMIN_SESSION_JWT_SECRET=$(openssl rand -hex 32) \
BOOP_PLATFORM_OAUTH_CLIENT_ID=<the App's client id> \
BOOP_PLATFORM_OAUTH_CLIENT_SECRET=<the App's client secret> \
BOOP_HOMELAB_TENANT_ID=homelab ... make -C apps/receiver run

# terminal 2 — the admin UI
BOOP_API_PROXY_URL=http://localhost:8080 \
BOOP_ADMIN_SESSION_JWT_SECRET=<same value> \
pnpm --filter @boop/web-admin dev
```

The web app's middleware verifies the same
`boop_admin_session` JWT the receiver mints, so both sides
need the identical secret value. Cookies are
`Secure`-flagged; browsers exempt `localhost`, so the
http://localhost:3001 loop works without TLS.

There is no IdP to run. The login flow uses GitHub OAuth, so
`/login` needs the platform App's `client_id` +
`client_secret` (the same pair the signup install path uses);
without them the route 503s. Admission is ownership of the
`qubitquilt` org, so the account you sign in with must own it —
that is a real GitHub round trip and the registered callback is
`https://admin.booppr.com/auth/admin/callback`, which will not resolve
to your `localhost` receiver. To exercise the admin UI locally
without the GitHub hop, mint a cookie directly
(`MintAdminSession`) and set `boop_admin_session`; the API gate
accepts a minted admin cookie, which is enough to work on
`/tenants`. For the full round trip, add a temporary callback URL
on the App pointing at a tunnel that forwards to :8080.

#### Tenant UI local dev (BOOP-37+)

The tenant UI is a real surface now, not just shells. It proxies
through Next.js rewrites — same origin, the receiver sees the
`boop_session` cookie as a first-party request:

1. Start the receiver (`make -C apps/receiver run`, needs the boot env
   from receiver.md — `BOOP_SESSION_JWT_SECRET` among them) on :8080.
2. Point the tenant app at it and share the session secret (the
   middleware (BOOP-37 D2) verifies the JWT locally with a `jose`
   verify):

```sh
cat > apps/web-tenant/.env.local <<'ENV'
BOOP_RECEIVER_URL=http://localhost:8080
BOOP_SESSION_JWT_SECRET=<same hex as the receiver's>
ENV
pnpm --filter @boop/web-tenant dev   # :3002
```

3. Sign in with GitHub at `/login?slug=<tenant>&return=/t/<tenant>/home`
   — the button hits the receiver's
   `/auth/tenant/<slug>/login`; GitHub calls back on the static
   `/auth/callback` (BOOP-86), which resolves the tenant from the
   `boop_oauth_tenant` cookie and redirects to
   `/t/<slug>/home` authenticated. A user with no memberships sees the
   "no tenants" message on that page.

   Like the admin flow, the callback URL is registered on the App as
   the public origin, so the local loop needs a tunnel (or a
   temporary callback URL on the App) for the GitHub hop.

4. `/api/*` and `/auth/*` rewrite to the receiver; both apps need the
   `Accept: application/json` discipline the route wrappers enforce.

Settings screens (BOOP-39–BOOP-41) are tenant-admin gated — sign in as a
user with the admin membership row. To verify a config edit reaches the
next runner Job, check the Job's `BOOP_PERSONA_JSON` /
`BOOP_MODELS_JSON` / `BOOP_DEFAULT_SKILL_SET_JSON` env in
`kubectl get job -o yaml`. A stored OpenRouter key is NOT in that env
block (BOOP-293): it mounts as a file, so check the pointer and the
Secret instead —

```sh
kubectl get job -n dev-tools <job> -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="BOOP_OPENROUTER_API_KEY_PATH")].value}'
kubectl get secret -n dev-tools <job>-byok -o jsonpath='{.metadata.ownerReferences[0].name}'
```

The path is `/secrets/tenant-openrouter-api-key` when the tenant has a
BYOK key and `/secrets/openrouter-api-key` when it does not. The
Secret disappears with the Job (`TTLSecondsAfterFinished`), so a Job
that has been reaped has no Secret either. The audit log screen shows
the `config.*.update` / `repo.*` / `member.*` rows backing each
mutation.

## Prereqs

- Go 1.26 (`go version`; matches the receiver's `go.mod` and the
  `golang:1.26-alpine` build image).
- Docker (BOOP-47): the receiver's data layer is Postgres; the
  tests need `BOOP_TEST_DATABASE_URL` and local runs need
  `make dev-db`.
- Node 26 (`node --version`).
- Bun (for the runner's install/typecheck/build loop — `bun --version`).
  The runner tests run under Node 26, the production runtime. See
  [QUB-10](https://linear.app/qubit-quilt/issue/QUB-10/convert-runner-to-using-bun).
- [`tokenade`](https://github.com/pi-infected/tokenade) on `PATH` for the
  runner's structural index. Optional: without it a run has no structural
  context and says so in its run stats. The runner's file reads need nothing.
- A kubeconfig with permissions to submit Jobs in a `dev-tools`
  namespace (for receiver end-to-end).
- A GitHub App's `app-id`, `installation-id`, and `private-key` (for any
  path that calls the GitHub API).
- `kubectl` and (optionally) `smee` for webhook forwarding.

## Receiver (`apps/receiver/`)

### Build

```
cd apps/receiver
make build          # → ./bin/receiver
make test           # go test ./... (needs BOOP_TEST_DATABASE_URL)
make vet            # go vet ./...
```

### Database (BOOP-47)

The store is Postgres. `docker compose up -d db` (repo-root
compose file) starts Postgres 16 with the dev credentials
`boop`/`boop`, database `boop`. Every test gets a database of its own,
cloned from a template that the `storetest` helper migrates once per
test process (BOOP-497); the clone is dropped when the test finishes.
The role needs `CREATEDB`, which the compose credentials have:

```
make dev-db   # docker compose up -d db (waits for healthy)
export BOOP_TEST_DATABASE_URL='postgres://boop:boop@localhost:5432/boop?sslmode=disable'
go test ./internal/store/ -race
```

`make dev` starts Postgres and runs the receiver against it
(migrations apply on boot). `make smoke` runs the tenant + run +
feedback round-trip (`BOOP_SMOKE=1`) and exits 0 on success.

### Run locally (no cluster)

For unit testing the HTTP layer without a real cluster, the
`internal/webhook` package is testable in isolation; the tests don't
require an in-cluster client.

### Run locally (with a cluster)

```
export WEBHOOK_SECRET=$(openssl rand -hex 32)
export GITHUB_APP_ID=...
export GITHUB_APP_PRIVATE_KEY="$(cat /path/to/key.pem)"
export KUBECONFIG=~/.kube/config
export BOOP_DATABASE_URL='postgres://boop:boop@localhost:5432/boop?sslmode=disable'
make dev            # dev-db + ./bin/receiver on :8080
```

Smoke test:

```
body='{"zen":"Smoke test ping.","hook_id":1}'
sig="sha256=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.*= //')"
curl -sS -X POST -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: ping' -H "X-Hub-Signature-256: $sig" \
  --data "$body" http://localhost:8080/webhook/legacy
# expect: 202 with status: ignored
# (a bare /webhook is a 404; per-tenant path is /webhook/<slug>;
#  an unsigned or wrong-key request is a 412 — HMAC is checked first)
```

For a real PR event, use smee.io to forward GitHub webhooks to your
local receiver.

### Container

```
make docker-build IMAGE=ghcr.io/<your-handle>/boop-receiver:dev
make docker-push
```

## Runner (`apps/runner/`)

### Build

```
cd apps/runner
make install        # bun install
make typecheck      # bun x tsc --noEmit + the local-CLI script gate
make build          # bun x tsc (compiles to dist/index.js)
make test           # node --test --experimental-strip-types --no-warnings (all tests)
```

QUB-136: the runner is TypeScript. `make build` compiles `src/`
into `dist/index.js` (via `bun x tsc`) — it is the real compile, not
a syntax check; the runtime image runs `node dist/index.js`, no
`tsx` in production. `make test` runs the suite under Node 26, the
production runtime; every test uses `node:test`. Bun remains the
install/typecheck/build tool. The suite must pass before the
build-runner GitHub Action will land a new :stable digest.
See [QUB-10](https://linear.app/qubit-quilt/issue/QUB-10/convert-runner-to-using-bun)
for the Bun rationale.

### Run locally (no cluster, no LLM)

For the header format and other pure helpers, the test suite is the only check:

```
cd apps/runner
make test                                              # all tests, under Node
node --test --experimental-strip-types src/review-header.test.ts  # just the header fixtures
node --test --experimental-strip-types src/lib/github.test.ts     # GitHub API surface
node --test --experimental-strip-types src/lib/openrouter.test.ts # SDK call, prompt builder, parser
```

### Run locally (against a real PR, outside a Job)

The runner is designed to run inside a K8s Job; all its env vars
(PR_OWNER, PR_REPO, PR_NUMBER, PR_HEAD_SHA, PR_BASE_REF, GITHUB_APP__,
OPENROUTER_API_KEY, BOOP__) are set by the Job template. To run it
locally, copy `.env.local.example` to `.env.local`, fill in the
secrets, and use the `local-run` wrapper which does the env-var
sanity check, the OpenRouter-key → secret-path bootstrap, and
the skill-mount + pre-staged-repo verification before invoking
the runner:

```
cd apps/runner
cp .env.local.example .env.local
# edit .env.local: set OPENROUTER_API_KEY, write a
# repo-scoped token to the path BOOP_GITHUB_TOKEN_PATH points at,
# set PR_HEAD_SHA to the commit
# you want reviewed
(source .env.local && make local-run)
# equivalent to: (source .env.local && npm run local-run)
```

The wrapper stubs `cloneRepo` so it doesn't try to re-clone over
the pre-staged repo (the production flow uses the App's installation
token for the clone, which doesn't work for a workstation clone
via `gh repo clone`). Everything else is real: the narrator calls
the model through the embedded OpenCode host, the GitHub side effects PATCH the status
comment + POST the summary + inlines against the actual PR. A
local run is a real review of a real PR.

QUB-136: the wrapper runs via `bun scripts/local-run.ts` so the
local dev loop does not need a `tsc` build first. Production
goes through `tsc → dist/index.js`; the dev loop bypasses the
build for iteration speed. The local dev loop runs under
`bun` end-to-end for install/typecheck/build (`bun install`,
`bun x tsc`); the test suite runs under Node 26, the production
runtime.

The runner will:

1. Mint a token.
2. Skip status updates (BOOP_STATUS_COMMENT_ID is empty, the runner
   logs `skip (no client or comment id)`).
3. Clone the PR.
4. Run the boop skill.
5. Post a fresh `## Boop review` comment.
6. Post inline comments.
7. Exit 0.

The PR you point it at will get a review comment. **Use a test PR.**

### Container

```
make docker-build IMAGE=ghcr.io/<your-handle>/boop-runner:dev
make docker-push
```

The build is `linux/arm64` only. On a non-arm64 host, use
`docker buildx` with a cross-platform builder (the CI workflow shows
the buildx setup).

## Skill edits (`apps/k8s/base/runner-config/skills/boop/`)

No image rebuild. Edit the file, commit, push. ArgoCD syncs the
ConfigMap; the next PR review uses the new version.

To preview a skill edit locally without ArgoCD:

```
# 1. Edit SKILL.md or any agents/review-*.md.
# 2. Render the ConfigMap from the current kustomize base:
kubectl -n dev-tools create configmap boop-runner-config \
  --from-file=apps/k8s/base/runner-config/ \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. The next Job submits and picks up the new ConfigMap.
```

For a faster preview, render the edited skill files into a
local ConfigMap and point the runner at it:

```
# 1. Edit SKILL.md or any agents/review-*.md.
# 2. Stage the edits as a ConfigMap and let the runner pick them up:
kubectl -n dev-tools create configmap boop-runner-config \
  --from-file=apps/k8s/base/runner-config/ \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. The next Job submits and picks up the new ConfigMap.
```

## Image publishing (CI)

The CI workflows run on push to `main`, on the unified release tag
(`v*`), and on `pull_request`. One workflow
per image plus guards:

- `build-receiver.yaml`
- `build-runner.yaml`
- `build-cli.yaml` (`apps/cli` → `ghcr.io/qubitquilt/boop-cli`)
- `sync-image-digests.yaml` (digest-pinning PR after a release build)
- `pinact.yaml` (fails PRs with unpinned `uses:` SHAs)
- `secret-scan.yaml` (fails PRs that introduce a credential)
  `sonarqube.yaml` is not an image workflow: push to `main` (source
  paths) plus `workflow_dispatch` only. Its `coverage-*` jobs run the
  same suites the per-component workflows run, and the final job scans
  the repo with the SonarQube Server scanner.

### Public repository posture

The source is public. The deployment is not: the cluster, the OpenBao
paths, and the tenant data all live outside this repository. What that
changes for anyone working in this repo:

- **Pull requests are limited to collaborators.** The repo setting is
  `pull_request_creation_policy: collaborators_only`, and it is not a
  politeness setting. Every workflow here runs on the self-hosted
  `boop-runner-set`, and those runners are pods inside the cluster:
  a pull request from an outsider would run its code on the cluster
  and reach the runner's network and service account. Restricting who
  can open a pull request is what keeps the self-hosted runners out
  of reach of the public. Do not relax it without moving the
  `pull_request` workflows to GitHub-hosted runners first.
- **Outside contributors need an approval before their workflow
  runs.** The org setting is `fork-pr-contributor-approval:
all_external_contributors`, and it is the second layer behind the
  setting above: if a pull request from outside ever does exist, its
  workflow does not run until someone with write access approves the
  run. GitHub's own warning is that "potentially malicious
  user-controlled workflow code will execute automatically" on a
  self-hosted runner once the approval is given, so the approval is
  the thing to be careful with. It is an org-level setting because
  GitHub refuses the repository-level equivalent while this repo is
  private.
- **GitHub secret scanning and push protection are on**, and
  `secret-scan.yaml` runs the broader gitleaks rule set beside them:
  the merged tree on every pull request, and every commit on every ref
  nightly at 02:30 UTC. The reviewed exceptions live in
  `.gitleaks.toml`; each one names a value that was checked and is not
  a credential, so a new entry needs the same review.
- **`main` requires a pull request**, with signed commits and a linear
  history, and no force push and no branch deletion. The ruleset and
  the branch protection both enforce it, and neither has a bypass
  actor, so an administrator cannot push to `main` either.
- **No pull request needs an approving review.** GitHub forbids an
  author from approving their own pull request, and `michaelruelas`
  is the only human with write access here, so requiring one would
  make every pull request he opens permanently unmergeable. The
  protection that matters against an attacker is kept instead: the
  pull request is required, admins are covered, a push to `main`
  needs a signed commit, and pull request creation is limited to
  collaborators. The code owners in `.github/CODEOWNERS` still ask
  for the review; they do not gate the merge. Raising the count to
  one needs a second reviewer first.
- **Credentials do not live here.** The receiver and the runner read
  them from OpenBao through External Secrets Operator. `docs/secrets.md`
  is the inventory of what exists and where it lives, not the values.
- **The action allowlist is the org's, and it is explicit.** The
  org-level policy lists every third-party action any repo in the
  org uses, by name, with `docker/*` narrowed to the four docker
  actions that are actually used. This repo additionally requires
  every `uses:` to be pinned to a full commit SHA, which the
  `pinact.yaml` workflow enforces. The org-level policy cannot require
  SHA pinning: nine other repos in the org still reference actions by
  tag, and turning it on would stop their workflows from running.

### Sonar coverage

SonarQube does not compute coverage — it imports reports a build
hands it, via the `sonar.go.coverage.reportPaths` and
`sonar.javascript.lcov.reportPaths` entries in
`sonar-project.properties`. The workflow's `coverage-*` jobs produce
exactly those files:

| Report                                        | Produced by                                                       |
| --------------------------------------------- | ----------------------------------------------------------------- |
| `apps/receiver/coverage/coverage.out`         | `CGO_ENABLED=0 go test -coverpkg=./... -coverprofile` (pg runner) |
| `apps/cli/coverage/coverage.out`              | same, no database                                                 |
| `apps/runner/coverage/lcov.info`              | `npm run test:coverage` (node --test lcov reporter)               |
| `apps/web-{admin,tenant}/coverage/lcov.info`  | `npm run test:coverage` (bun lcov reporter)                       |
| `packages/{ui,api-client}/coverage/lcov.info` | `npm run test:coverage` (bun lcov reporter)                       |

Each package carries a `test:coverage` script beside its `test`
script; `apps/runner`'s file list must stay in sync with its
Makefile's `test` target. Every report is generated from inside its
own package, so `.github/scripts/sonarqube-normalize-coverage.sh`
rewrites its paths before the scan: the Go profiles carry
import-path-qualified entries (the module path from `go.mod` plus the
package path — real `go test -coverprofile` output, probed on
go1.26.10), which the script strips and replaces with the module
directory; the lcov reports carry package-relative paths (probed on
node 26 and bun 1.3.14), which it prefixes. The scanner matches
report entries against analyzed paths — an unmatched entry imports
nothing and reads 0%. The script's contract test (`script-check.yaml`)
pins the transformation, and the config contract test pins the
report-path join — properties entries ↔ normalize calls ↔ upload
paths, in both directions — plus the runner's test-file list across
its three hand-maintained copies (the Makefile's `test` target,
package.json's `test`, and `test:coverage`).

Scope facts that live in `sonar-project.properties`:
`sonar.test.inclusions` classifies the colocated tests as test code
(they are inside the source roots), `sonar.coverage.exclusions`
removes `apps/web-site` and `tools/` from the coverage metric only
(issues still analyzed), and `sonar.exclusions` keeps the generated
files out of the scan entirely. If a surface's coverage reads 0%
after this lands, check the scanner log's coverage-import lines
first — a renamed or missing report shows up there.

To cut a release, dispatch the `Release` workflow with the bare
version (see [Cut a release](#cut-a-release)). Pushing the unified
tag by hand is the manual image-only equivalent, not a release:
every build workflow fires and moves `:stable`, but no GitHub
release, notes, or CLI binaries are created, and the version is
burned (the release workflow refuses an existing tag). A push to
`main` publishes `main` and `main-<shortsha>` tags and deploys
nothing; the overlay pins digests written by release syncs, never
a moving tag.

## Model invocation

The runner hosts [OpenCode](https://opencode.ai) in-process through
`@opencode/sdk`. There is no subprocess, no sidecar, and no model
template file. The model name comes from the `OPENROUTER_MODEL` Job env
var; the provider and its credential come from `BOOP_LLM_PROVIDER`
(`openrouter` by default). Telemetry is read from the session messages
(`prompt_tokens`, `completion_tokens`, `cost`).

Model fallback (BOOP-62, parsed in `apps/runner/src/lib/config.ts`):
`BOOP_OPENROUTER_MODEL_FALLBACKS` is a comma-separated list of model
ids. On an OpenRouter run the chain rides the same request as `models`
so OpenRouter itself falls back; on any other provider the adapter
tries each id in order. `BOOP_OPENROUTER_PROVIDER_*` routing
preferences map to OpenRouter's `provider` object on OpenRouter runs
and are logged as inapplicable on other providers.

### Provider selection

The runner's model provider is a cluster-wide setting:

```yaml
env:
  - name: BOOP_LLM_PROVIDER
    value: openrouter # or "opencode"
```

The receiver forwards it to every review Job. `openrouter` (the
default) reads `OPENROUTER_API_KEY`; `opencode` reads
`OPENCODE_API_KEY`; a custom provider id reads `BOOP_LLM_API_KEY`.
`BOOP_LLM_BASE_URL` overrides the endpoint for a gateway or a local
test. There is no per-PR override: switching providers for one review
means a one-off Job with the env set.

### Smoke testing a single PR

1. Push a commit to a test PR.
2. Within a few seconds, a status comment with a progress checklist appears. Within
   1-3 minutes, a `## Boop review` summary appears.
3. Verify the runner logs include `stage: "opencode"` in the
   `narrator/starting` log line. The narrator's exit line carries
   `mode: "opencode"` and the telemetry block (`tokens_in`,
   `tokens_out`, `cost_usd`, `step_count`).

### Diagnostic queries

```
# Show the provider the Job was launched with
kubectl get job -n dev-tools <job-name> -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="BOOP_LLM_PROVIDER")].value}'

# Show the narrator's exit telemetry
kubectl logs -n dev-tools -l app=boop,pr-number=<N> --tail=200 | grep '"stage":"narrator".*"msg":"exit"'
```

## Local review scripts

Offline personal-review tooling in `apps/runner/scripts/` (no K8s;
runs a review from your workstation against `$BOOP_HOME`, default
`~/.boop`):

- `boop-local review <owner/repo#N>` — the installable local review command.
  Build it with `make -C apps/runner build-local-cli`; install it with
  `make -C apps/runner install-local-cli` (default
  `~/.local/bin/boop-local`, plus the `boop-review` compatibility alias). The binary bundles Bun, OpenTUI, and the
  skill catalog, so it runs outside this checkout. Building it requires
  Bun 1.4 or newer. `boop-local doctor`
  checks the runtime prerequisites. Ctrl+K (Cmd+K where the terminal
  delivers the meta modifier) opens the terminal's
  command palette for model, clone-mode, and rerun commands;
  arrow keys and Enter expand the live stage tree.
- `bun run review <owner/repo#N>` — the source-mode single PR review
  (`scripts/review.ts`); re-running the same PR resolves the same
  dirs, so runs are resumable.
- `bun run review-all` — reviews every open PR that requested your
  review, one at a time (`scripts/review-all.ts`).
- `bun run gc` — prunes the `$BOOP_HOME` review tree
  (`scripts/gc.ts`).
- `bun scripts/resume.ts` — crash recovery for an interrupted
  `review` run, resuming from `workdir/expert-progress.json`. Not a
  package.json script; invoke it through bun directly.

### The local clone's diff range

A local review grades the PR's diff, and the diff range is
`<base ref>...<head SHA>` — the base is a NAME, so the clone has to
make that name resolve to the PR's base. Two things have to hold,
and the local path establishes both before the first LLM call
(`scripts/repo-cache.ts`, `scripts/review.ts`):

- **The base's ancestry is in the object store.** Fetching the base
  by SHA alone lands one commit with no history, and a merge base
  needs the history. The base ref is therefore fetched by name.
- **The head's chain reaches the base.** A `--depth=1` fetch makes
  the fetched commit a _shallow root_ — git records it in the
  store's `shallow` file and treats its parents as absent. Two
  shallow roots have no merge base. The local fetch uses the
  production clone depth (`REVIEW_CLONE_DEPTH` = 200).

When the range still has no merge base, the runner falls back to a
two-dot range, and that fallback compares _trees_ — so the scope
silently widens to everything that differs between the two tips.
On 2026-10-21 a 14-file PR was reviewed as 10,801 files: the
store's `develop` was six weeks stale, its merge base with the head
was an ancestor of the PR's base, and the range picked up every
change that landed on the base branch in between.

The local path therefore binds the base ref to the PR's base SHA
(the commit GitHub reports the PR was opened against) when the
branch tip does not reconcile, and refuses to run when neither
does. On top of that, the review compares the staged range's file
count against GitHub's own count for the PR and **aborts before
spending anything** when they disagree (`scopeMismatch` in
`scripts/status.ts`). A range wider than 2x the PR's file count
means the review is not looking at the PR; the tolerance covers the
one legitimate case, a PR where every file is renamed, which
`--no-renames` counts twice.

## End-to-end smoke test

1. Pick a test PR in the `qubitquilt` org (or any repo the App is
   installed on).
2. Push a commit to the PR's branch.
3. Within a few seconds, a status comment with a progress checklist appears. Within 1-3 minutes, a
   `## Boop review` summary appears with findings and inline
   comments.
4. Push another commit. The status label should be `re-review #2`.
   The summary should review only the diff from the previous head
   (look for the `Re-review #N` line in the prompt and the
   `previous_head_sha:` field in the run logs), not the full
   `main..<head>` range. After the new review posts, any prior
   Boop review threads on lines that are no longer in the diff
   should be auto-resolved, and prior Boop status / summary
   comments should be minimized — the PR thread should now show
   only the new review at the top.
5. Comment `@BoopPr review` on a third push. The receiver
   reacts 👀 on your trigger comment; the runner posts a status
   comment with the progress checklist like any other run, and the
   checklist advances as stages pass. There is no terminal reaction
   on the trigger comment.
6. Comment `@BoopPr review` again on the same head SHA. The runner
   should NOT re-run; the receiver should post an "Already sniffed"
   reply.
7. To exercise the comment-triggered path against a single new head
   SHA when you already have a status comment on an earlier review,
   push a fresh commit and add a `@BoopPr review` comment — the
   👀 appears immediately and the new status checklist follows.

## Test commands

```
# Receiver
cd apps/receiver
make test           # all Go tests
make vet            # go vet ./...

# Runner
cd apps/runner
make build          # bun x tsc → dist/index.js
make test           # all unit + integration tests (Node)

# End-to-end (smoke)
kubectl logs -n dev-tools -l app=boop-receiver --tail=200
kubectl logs -n dev-tools -l app=boop,pr-number=<N> --tail=200
```

## Debugging a stuck review

```
# What Jobs are in flight?
kubectl get jobs -n dev-tools -l app=boop

# Pod logs for a specific PR
PR=<owner>-<repo>-<N>
kubectl logs -n dev-tools -l app=boop,pr-number=<N> --tail=300

# The full Job + pod details
kubectl describe job -n dev-tools boop-<owner>-<repo>-<N>-<sha7>
kubectl describe pod -n dev-tools -l job-name=boop-<owner>-<repo>-<N>-<sha7>
```

If the runner is timing out at 25 min, the Job is hung inside
the model call. Re-push to clear (a new head SHA → new
Job). If the Job is hitting the 30-min `activeDeadlineSeconds`,
the SDK call finished but a post-review step is stuck — check
the runner logs for the last `stage` JSON field.

If the receiver is dropping webhooks with 412, the `WEBHOOK_SECRET` in
the cluster does not match the GitHub App config. Compare
`kubectl -n dev-tools get secret boop-secrets -o jsonpath='{.data.WEBHOOK_SECRET}'`
(b64-decoded) to the GitHub App's webhook secret.

## Cut a release

Releases are unified: one product version, one `vX.Y.Z` tag, one
build wave, one GitHub release — modeled on OpenChamber's release
workflow. Two steps, both human choices:

1. Merge `changelog/<version>.md` to `main` (frontmatter `version`
   plus a two-to-six-word `title`, then `### New` /
   `### Improvements` / `### Fixes` / `### Misc` groups; format in
   [changelog/README.md](../changelog/README.md)). The release
   workflow renders it and fails closed without it, so preview it
   with:

   ```sh
   bash .github/scripts/release-notes.sh <version> /tmp/release-notes.md
   ```

2. Dispatch the `Release` workflow (`release.yaml`) from `main`
   with the bare `version`. `dry_run: true` validates the version,
   changelog, and tag availability without changing anything.

The workflow pushes the tag, creates the draft release, builds all
six surfaces at the one version, attaches the versioned CLI
binaries (`boop-<version>-linux-amd64`, `boop-<version>-linux-arm64`,
`boop-<version>-darwin-amd64`, `boop-<version>-darwin-arm64`) plus
`boop_sha256sums.txt` whenever the cli build succeeded, and — only
when every build is green — publishes the release and then dispatches one digest sync
at that version. A failed wave publishes nothing, dispatches no
sync, leaves the draft unpublished, and burns the tag; finish the
failed builds at the tag by hand, publish, and dispatch the sync,
or fix forward with a new version. Full semantics live in
[deployment.md](./deployment.md#release-workflow-cutting-the-tag);
the step-by-step operator procedure is the
[release runbook](./release-runbook.md).

## Shared Go and TS contract fixtures

When one contract is implemented in both the Go receiver and the
TypeScript runner, pin it with **one checked-in JSON fixture** that both
test suites read directly — not two copies of the expected values. This
is the checked-in Go/TS contract fixture pattern; it generalizes from
[#1204](https://github.com/qubitquilt/boop/issues/1204) (BOOP-443, the
`BOOP_OPENROUTER_API_KEY_PATH` env contract) and
[#865](https://github.com/qubitquilt/boop/issues/865) (BOOP-486, the
`wrapUntrusted` framing contract).

### Location and consumption

There is no generator and no shared runtime package. The fixture is
checked into the runner tree:

- Job/env contracts live at
  `apps/runner/src/lib/testdata/<id>-<subject>-contract.json`.
- Golden input/output cases live beside the module they pin at
  `apps/runner/src/lib/<module>/testdata/<subject>.json`.

Go tests in `apps/receiver/internal/webhook/` read the path with
`os.ReadFile("../../../runner/src/lib/testdata/...")` and
`json.Unmarshal` into a local anonymous struct with `json` tags. Because
the path crosses from the receiver tree into the runner tree, those
tests require a full checkout containing both. TS tests read the same
file with `readFileSync(new URL("./testdata/...", import.meta.url), "utf8")`
and `JSON.parse(...) as { ... }`.

Each suite then asserts its own side's behavior against the shared
values: the Go suite renders the Job and checks its env and mounts, while
the TS suite feeds the names and paths through `loadConfig` or `run`, or
compares wrapped bytes. Because each suite reads its expected values
from the fixture, a one-sided rename or framing change fails that
drifted side's own test against the unchanged fixture; editing the
fixture alone cannot make either implementation pass.

### Existing exemplars

| Fixture                                                             | Shape and what it pins                                                                                                                                                                                                                | Go consumer                                                                                                           | TS consumer                                                           |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `apps/runner/src/lib/testdata/boop443-openrouter-env-contract.json` | Flat `envName`, `platformPath`, `tenantPath`; the `BOOP_OPENROUTER_API_KEY_PATH` env name and the two key mount paths (#1204 / BOOP-443).                                                                                             | `apps/receiver/internal/webhook/boop417_test.go` (`TestBOOP443OpenRouterEnvContract`)                                 | `apps/runner/src/lib/config.test.ts`                                  |
| `apps/runner/src/lib/testdata/boop551-isolated-env-contract.json`   | Flat `cacheDirEnvName`, `tokenadeDirEnvName`; the two isolated-mode path env names (`BOOP_TENANT_CACHE_DIR`, `BOOP_TOKENADE_DIR`; #1451).                                                                                             | `apps/receiver/internal/webhook/boop551_isolated_test.go` (`TestBOOP551_TheIsolatedEnvContractIsSharedWithTheRunner`) | `apps/runner/src/lib/config.test.ts`, `apps/runner/src/index.test.ts` |
| `apps/runner/src/lib/prompt_parts/testdata/wrap_untrusted.json`     | `cases[]` with `name`, `bodies`, `delimiters: {open, close}`, `wrapped[]`; byte-exact untrusted framing — the data-not-instructions text, delimiter escalation, one pair shared across blocks, and verbatim bodies (#865 / BOOP-486). | `apps/receiver/internal/webhook/fix_prompt_test.go` (`TestFixPromptUntrustedSharedFixture`)                           | `apps/runner/src/lib/prompt_parts.test.ts`                            |

The env contracts pin the _names_ (and, for OpenRouter, the two path
values); the boundary values on either side are still asserted by their
own suite. The golden framing fixture pins exact expected bytes: Go
calls `fixPromptUntrustedDelimiters(c.Bodies...)` and
`wrapUntrusted(body, open, close)`, TS calls
`untrustedDelimiters(c.bodies.join("\n"))` and
`wrapUntrusted(body, delimiters)`, and both compare the resulting
`delimiters` and `wrapped` strings.

### Minimal example

`apps/runner/src/lib/testdata/boop551-isolated-env-contract.json`:

```json
{
  "cacheDirEnvName": "BOOP_TENANT_CACHE_DIR",
  "tokenadeDirEnvName": "BOOP_TOKENADE_DIR"
}
```

Go (`apps/receiver/internal/webhook/boop551_isolated_test.go`):

```go
data, err := os.ReadFile("../../../runner/src/lib/testdata/boop551-isolated-env-contract.json")
// json.Unmarshal into a local struct with matching json tags, then
// assert jobEnv(t, job, contract.CacheDirEnvName) against workMountPath+"/repo".
```

TS (`apps/runner/src/lib/config.test.ts`):

```ts
const contract = JSON.parse(
  readFileSync(
    new URL("./testdata/boop551-isolated-env-contract.json", import.meta.url),
    "utf8",
  ),
) as { cacheDirEnvName: string; tokenadeDirEnvName: string };
// loadConfig({ ...validEnv, [contract.cacheDirEnvName]: "/work/repo" })
// must yield ctx.tenantCacheDir === "/work/repo".
```

### Starting a new Go/TS mirror

1. Add one JSON file under `apps/runner/src/lib/testdata/`, named
   `<short-id>-<subject>-contract.json`, or beside the runner module for
   golden input/output cases. Store only contract values — env names,
   mount paths, or exact expected bytes — never credentials.
2. Read it from the receiver test with `os.ReadFile` and assert the
   rendered Job (env var, mount, or generated text), not just that the
   JSON parses.
3. Read the same path from the runner test with
   `readFileSync(new URL(...))` and assert `loadConfig` or the module's
   behavior against those values.
4. Change the fixture and both suites in the same commit. Never update
   only one suite's expectations; that is the drift the shared fixture
   exists to catch.

## Common dev tasks

| Task                                       | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a new lens                             | [skills.md](./skills.md#editing-the-skill)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Add or change a concern bundle             | [skills.md](./skills.md#the-concern-bundles-boop-1369). The bundle definitions live in `apps/k8s/base/runner-config/skills/boop/review/_bundles.yaml`; the runner's `gen-skill-index.ts` writes the runner's bundle index (`apps/runner/src/lib/experts/bundle_index.gen.ts`) and the receiver's bundle seed (`apps/receiver/skills/bundle_seed.json`) from them. Every skill declares the `question_kind` it answers in its frontmatter, and every skill belongs to exactly one bundle — the generator rejects a bundle that mixes kinds, a skill in no bundle, a skill in two, and a contract kind outside the vocabulary. The receiver seeds `concern_bundles` + `concern_bundle_skills` from the seed at boot (the seed is parsed once at boot and handed to the store), and `ResolveConcernBundles` filters the rows to the bundles the runner's catalog has and each bundle to the skills the catalog gives it, so a stale row never reaches a Job.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change the tier ceiling                    | The ladder counts **packets** (BOOP-1370): solo 3, power_solo 5, team 8, enterprise 12. The stored column is `tier_skill_quotas.max_packets_per_review` — migration v70 renamed `max_skills_per_review`, and a landed migration is never edited, so a further change is a new migration. The numbers are seeded in migration v22 (`ON CONFLICT DO NOTHING`, so an operator's tuned ceiling survives a re-seed). The receiver reads and writes the ceiling in `apps/receiver/internal/store/skills.go` (`GetTierPacketQuota`, `UpdateTierPacketQuota`), and the admin tier PATCH is wire-owned (`apps/api/openapi.yaml`, the `max_packets_per_review` field) — regenerate the Go and TypeScript type targets in the same commit. The packet set the ceiling bounds is `ResolvePacketSet` (`apps/receiver/internal/store/packets.go`): the concern bundles the tenant's tier may dispatch, filtered to the bundles the runner's catalog has. The Job carries the packet set in `BOOP_PACKET_SET_JSON` (BOOP-1378) and the ceiling in `BOOP_SKILL_QUOTA`; the runner binds the packet set as its bundle menu (`apps/runner/src/lib/experts/registry.ts`) — the resolved skill set stays the skill menu, the fallback's dispatch panel.                                                                                                                                                                                                                                               |     | Change the untrusted-text framing | One wrapper: `wrapUntrusted` in `apps/runner/src/lib/prompt_parts.ts`. Every prompt builder that carries PR-controlled text goes through it — the repository conventions (`lib/repo_context.ts`), the CI artifact (`lib/ci_artifact.ts`), and the PR title and description (`lib/pr_narrative.ts`). The wrapper owns the boundary (a marker the text cannot contain) and the data-not-instructions instruction; the caller owns the framing (where the content came from, how to weigh it). The runner has no prompt surface for review comments or issue text — comment bodies are read only to parse the dedupe markers. |
| Change the obligations pass                | `apps/runner/src/lib/obligations.ts` owns the pass: the scan prompt, the verifier prompt, the parsers, and the bounds. The sub-stage lives in `lib/workflow.ts` between `gather` and `kill-filter`, so the findings it produces meet the same gates as every other finding. The "read both ends" rule is enforced by the read tracker (`hasOpenedPath` in `lib/reading_coverage.ts`), which the verifier's own tool calls fill — a verdict from a call that did not open both ends is discarded, and the trust rule is in the verdict's type so a caller cannot consume a verdict without it. A violation carries the line it anchors to: the kill filter drops a finding with no path:line. The pass is bounded, concurrent, and fail-open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Change the adversary trap pass             | `apps/runner/src/lib/adversary_traps.ts` owns the generation prompt, the parser, the trap validator, and the settled dedupe rule (same path AND snippet overlap OR title equal — no model calls; the normalizers reuse the provenance key's folding and line_anchor's snippet splitter). The sub-stage lives in `lib/workflow.ts` right after `adversary`, so a generated trap re-enters the pipeline through the kill-filter re-gate (the BOOP-69 shape). Bounded (one call, `TRAPS_MAX_FINDINGS`), fail-open, and switchable only through the adversary's own switches — there is no separate trap flag. Provenance rides the `adversary-trap` lens, the `adversaryGenerated` stamp, and the body's source note.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Change the pre-existing gate               | `apps/runner/src/lib/preexisting.ts` owns the mechanical signal: the ±2-line anchor window at HEAD (line_anchor's shared normalizer; a window under 20 normalized characters is unevaluable — a `}`-shaped neighborhood near a file edge or between blanks would match anywhere) matched against `git show <merge-base>:<path>` (the scope's range decides the base; the readers are memoized per path), the `stampedWithIdFindings` predicate both post stages share, and the `reportIdlessStamps` log spine both stages and the gate's writer-invariant watch route through. The summary section's copy (heading, explainer, bullets, dedupe guard) lives beside it in `preexisting-section.ts`. The sub-stage sits right after `kill-filter` and STAMPS the finding in place — the finding stays a kept finding (the maintainer's 2026-11-03 decision); the summary stage (`workflow_macro_stages.ts`) moves its row into the labeled pre-existing section and the inlines stage withholds its inline post, while the review's `inlineComments` stay intact so the bench serializer carries the finding (bench-adapter/bench-findings are untouched). The label states only what the mechanism knows (unchanged at base — never a causal claim; PR #832 counts pre-existing findings among the golden TPs). Fail-soft: any read failure leaves the finding untouched. Approximation + edges: [runner.md](./runner.md#the-pre-existing-gate-boop-471).                          |
| Change the untrusted-text framing          | One wrapper: `wrapUntrusted` in `apps/runner/src/lib/prompt_parts.ts`. Every prompt builder that carries PR-controlled text goes through it — the repository conventions (`lib/repo_context.ts`), the CI artifact (`lib/ci_artifact.ts`), the PR title and description (`lib/pr_narrative.ts`), and the stored PR narrative (`renderNarrativeBlock`). The wrapper owns the boundary (a marker the text cannot contain) and the data-not-instructions instruction; the caller owns the framing (where the content came from, how to weigh it). A prompt that carries several blocks passes ONE marker pair for all of them, chosen against every block's content — a marker each block picked for itself would let one block's body carry another block's marker. The runner has no prompt surface for review comments or issue text — comment bodies are read only to parse the dedupe markers. The receiver's agent fix prompt (BOOP-481) implements the same contract Go-side: `wrapUntrusted` + `fixPromptUntrustedDelimiters` in `apps/receiver/internal/webhook/fix_prompt.go`, byte-identical instruction text; change both languages together or the two framings drift.                                                                                                                                                                                                                                                                                                   |
| Change the agent fix prompt                | The offline local-review equivalent lives in `apps/runner/scripts/fix-prompt.ts` and reads local artifacts; the writer emits `fix-prompt.md`. `apps/receiver/internal/webhook/fix_prompt.go` owns the renderer (`renderFixPrompt`, pure — the coverage counts ride the input); the severity order reads `store.PRFindingSeverities`, the one ladder the filtered reads and the `?severity=` parser also use (the spec's generated enum is the copy a rename there regenerates); the handlers live beside `tenant_runs_detail.go` (run scope: per-run `findings`, `?include=` filter) and `tenant_pr_detail.go` (PR scope: `pr_findings`, `?state=` / `?severity=` filters), with routes in `cmd/receiver/main.go`. The wire shapes are spec-owned (`apps/api/openapi.yaml` `TenantRunFixPromptResponse` / `TenantPRFixPromptResponse`) — regenerate all three type targets in the same commit. The CLI's `boop runs prompt` / `boop prs prompt` (`cmd/boop/`) print `prompt` bare on stdout; `--json` prints the envelope.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Add a per-language rule                    | [skills.md](./skills.md#adding-a-language). The rule layer has no generator: a new language is a file under `skills/boop/rules/`, a `configMapGenerator.files` entry in `apps/k8s/base/kustomization.yaml` (outside the generated block), and a `KeyToPath` entry in the hand-written `items` prefix in `apps/receiver/internal/webhook/jobbuilder.go`. The rules directory IS the catalog — the runner lists it at runtime — so `skill_index.gen.ts` and `skillvolumes_gen.go` stay untouched. The runner and the CLI's `boop rules check` share one matcher contract, pinned by `apps/runner/src/lib/rules/testdata/resolution.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Change a tenant-authored lens              | The entry shape is enforced in four places that must agree. Shape rules live in the receiver's `validateCustomSkills` (`apps/receiver/internal/tenantconfig/fields.go`) — the source of truth — and are mirrored in `apps/web-tenant/src/lib/config-schemas.ts`, so change both or a doc that passes zod will 422. The runner parses the same shape in `parseCustomSkillsDoc` (`apps/runner/src/lib/experts.ts`), builds the expert in `makeCustomExpert` (per-lens `model` / `temperature` precedence over `agents.yaml` and the tenant `models` doc), and caps the merged panel at `dispatchCeiling()` in `skillDispatchSubStage` (`apps/runner/src/lib/workflow_dispatch_stages.ts`) — authored lenses share the tenant's tier quota with the catalog panel. Tightening the shape needs a forward migration in `apps/receiver/internal/store/migrations.go`: a PATCH replaces the whole array, so a stored entry the new validator rejects locks that tenant out of the field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Change the review header format            | `apps/runner/src/review-header.ts` + `apps/receiver/internal/github/client.go` (mirror both) + their tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Change the dedup key                       | `apps/receiver/internal/store/rerun.go` `BuildJobName` — the identity's digest (BOOP-522) — and `apps/receiver/internal/webhook/identity.go` `facetIdentity` / `anchorIdentity`, the receiver's half of it. Both halves of the anchor (`runs.anchor_type`, `runs.anchor_ref`, BOOP-559) are hash inputs, and the intent carries them into the name. Nothing parses a run id any more: the coordinates live in the `runs` columns and in the Job's labels and annotations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Add a workflow definition                  | `workflows/<id>.yaml` — the document, named after its id — with `workflows/README.md` beside it (the schema's README: every field, and which side reads it). The contract test (`apps/runner/src/lib/definition.contract.test.ts`) validates every document in the directory, so a malformed definition fails the build rather than a Job. The runner reads the stage-level half (`apps/runner/src/lib/definition.ts`) and the receiver reads the workflow-level half (`apps/receiver/internal/workflow/definition.go`); each ignores the other's fields. The threshold default of 0.8 lives in `apps/runner/src/lib/decisions/policy.ts`, not in the schema.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Change the review workflow                 | `apps/receiver/internal/workflow/review.go` owns the submit -> receive -> reconcile workflow (BOOP-525). Step 1 calls the shared submit service's `SubmitIntent` (`apps/receiver/internal/webhook/submission.go`), which keeps the runs row -> Lease -> Job ordering; the workflow never builds a Job. Step 2 receives on `TerminalTopic(runID)` with `ReceiveTimeout(activeDeadlineSeconds)`. Step 3 records the terminal status and clears the pending review row using the store directly. On `ErrSubmissionParked` with `BOOP_ORCHESTRATOR_DBOS=1`, `parked-cleanup` calls `ParkedCleanup` in `apps/receiver/internal/store/pending_reviews.go` to cancel the run and delete its head-guarded pending row in one transaction; with the flag off, the legacy queue drain handles the parked row. The queue and workflow are registered at boot by `ReviewOptions` in `cmd/receiver/main.go`; the runner's definition interpreter is a different surface. Tests drive the workflow through DBOS with an injected submit edge and store, so no cluster Job is involved.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Change the review's working tree           | `BOOP_REPO_MODE` picks the mode (`apps/receiver/internal/webhook/repo_mode.go`), read once at boot and logged as `the review working tree mode is set`. In the isolated mode the receiver gives each review its own directory (`jobbuilder.go`: a `job-work` emptyDir at `/job`, the tenant's storage quota as its size limit) and stamps three paths on the Job — `BOOP_REPO_DIR`, `BOOP_TENANT_CACHE_DIR`, `BOOP_TOKENADE_DIR` — which the runner reads in `lib/config.ts` and applies in `lib/git.ts` (`isolatedCheckout`) and `lib/tokenade_cli.ts` (`useTokenadeDir`). The mode crosses a surface boundary: the receiver's Job spec, the runner's checkout, and the PVC's contents (a git cache instead of a working tree) all change together. The mode also decides whether the review path takes the per-repo Lease (`repo_mode.go` is the canonical statement; `submit.go` clears the intent's Lease name in the isolated mode). The tenant's concurrency budget lives beside it: `tenants.max_concurrent_reviews` (migration v71) and `PlanSpec.MaxConcurrentReviews` (`store/pricing.go`), resolved by `store.TenantQueueState` and enforced by `store.ReserveRunWithinBudget`, whose budget resolution, count and write are one transaction under a per-tenant advisory lock. The run row's write is shared with `UpsertRun` through one helper (`store.upsertRunTx`), so a migration that adds a runs column cannot under-write a row on one path and not the other. |
| Change the request grammar                 | `apps/receiver/internal/webhook/handler.go` `reviewRequestRegex`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Add a new env var to the Job               | `apps/receiver/internal/webhook/jobbuilder.go` (`reviewJobEnvVars`) + `apps/runner/src/lib/config.ts` `loadConfig` (env destructuring) + `apps/runner/src/index.ts` (ctx field uses). If it can change a prompt, model, decision threshold, or budget, classify it in `apps/runner/src/lib/prompt_inputs.ts` (and its post-freeze manifest) — the inventory test fails an unclassified read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Change which secret a Job carries          | No key value may ride the Job spec — `kubectl get job -o yaml` is readable by anyone with Job read access, and etcd stores env values unencrypted. The contract is a pointer: `reviewJobEnvVars` sets `BOOP_OPENROUTER_API_KEY_PATH` and `BOOP_GITHUB_TOKEN_PATH`, `jobbuilder.go`'s `tenantKeyMount` / `tenantKeyVolumeFor` / `githubTokenVolume` add the mounts, `jobs.go`'s `createTenantKeySecret` / `createGitHubTokenSecret` write the Secrets with an `ownerReference` so the Job's TTL reaps them, and the runner's `handshakeStage` reads the file with no env fallback. A key that needs to reach a pod also needs an RBAC grant in `apps/k8s/base/role.yaml` and a `tools.ts` `SECRET_TOKENS` entry. The GitHub credential the Job uses is a narrowed per-Job installation token the receiver mints at submit time from the profile's `token_permissions` and `repository_scope` (BOOP-564) — the App private key is never mounted into a runner Job. `apps/receiver/internal/webhook/boop417_test.go` asserts the rendered Job carries no key value; `apps/receiver/internal/webhook/boop564_test.go` pins the narrowing, the mount, and the deadline cap.                                                                                                                                                                                                                                                                                                            |
| Tune the auto-fix budget                   | The four `BOOP_AUTOFIX_*` knobs (`BOOP-157`) are Job-template env, not `reviewJobEnvVars` — the receiver needs no code when a tenant raises them, but `runner_resources.active_deadline_seconds` must cover the review ceiling + the fixer slice (see the runner's boot `runner-budget` line), and a longer fixer slice holds the repo Lease longer (BOOP-16). See [operations.md](./operations.md#auto-fix-lease-queueing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Tune which files a review covers           | `apps/runner/src/lib/selection.ts` owns the pure selector + the built-in default/secret/extension lists. A repo tunes itself with `.boop/review.yaml` (`include` / `exclude` / `max_lines_per_file`); a run overrides with `BOOP_REVIEW_INCLUDE` / `BOOP_REVIEW_EXCLUDE` / `BOOP_SELECT_MAX_LINES`. See [runner.md](./runner.md#deterministic-file-selection-boop-297).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Bump the OpenCode SDK version              | `apps/runner/package.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Add a new cluster overlay                  | [deployment.md](./deployment.md#to-add-a-new-cluster)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Change a status row / wording              | The checklist rows and their stage mapping live in `apps/runner/src/lib/checklist.ts` and `checklistUpdatesForStage` in `apps/runner/src/lib/workflow.ts`. The status comment is rendered by the runner; the receiver only creates the Job. There is no receiver-side status template.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Add a run status                           | The enum lives in `apps/api/openapi.yaml` (`RunStatus`) + `apps/receiver/internal/store/runs.go` (`Status*` constants) — regenerate both type targets in the same commit. Then sweep every switch that reads it: the receiver's status-filter validation (`tenant_api.go`, `admin_runs.go`), the reconciler's terminal write + tracked-PR completion (`k8s_reconcile.go`), the daily-cap counter (`tenants.go CountTenantReviewsToday`) and the success-rate queries (`admin.go`, `kpi.go`) whose denominators the new status must either join or be excluded from — decide and write the exclusion down. The web apps' badges (`packages/ui` RunStatusBadge) accept statuses permissively.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Change a pipeline step                     | The runner's pipeline is in `apps/runner/src/index.ts` (orchestration) plus `apps/runner/src/lib/*.ts` (steps). New tests belong next to the module they cover (`src/lib/<module>.test.ts`); the integration test in `src/index.test.ts` exercises the wiring. Adding a sub-stage means updating the `REVIEW_SUB_STAGES` list AND its `deepEqual` guard in `src/lib/workflow-stages.test.ts` plus the `state.sub.sniff` assertion — three places, all deliberate pins. A new post-freeze stage also needs a `FREEZE_MANIFEST` entry in `src/lib/prompt_inputs.ts`; the contract test fails without one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Add a feature flag                         | `apps/runner/src/lib/flags.ts` (`FLAG_*` constant + `RUNNER_FEATURE_FLAG_KEYS`) + the gate that reads it. `flags.test.ts` scans the real sources and pins the gate count, the declared-key list, and the wire spelling — update all three or the guard fails. Then `cd apps/runner && bun scripts/gen-flag-keys.ts` so the receiver's generated `flagkeys_gen.go` matches — that list is the admin UI's "unknown key" warning source, and its drift test covers it. The flag is enabled per tenant or per repo from the admin settings page (BOOP-354); flags gate runner behavior only, never receiver routing — with the single, deliberate exception BOOP-565 records: the `auto_fix` flag is the one receiver routing the run's profile (`auto_fix: true` → the run executes as `review-autofix`; see docs/receiver.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Add or retune a decision                   | `apps/runner/src/lib/decisions/policy.ts` holds the switches and thresholds for every Decisions API (Jev) question. Adding a decision name there needs no `Ctx` field. Its wire shapes are in `decisions/types.ts`; the call sites are `bundle_assignment.ts`, `packet_completeness.ts`, `validate.ts`, `decisions/backstops.ts`, and `decisions/new.ts`. See [runner.md](./runner.md#decisions-api-jev).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change a design token                      | `packages/ui/src/tokens.source.ts` is the only place a colour is written by hand. Change it there, then `cd packages/ui && bun scripts/gen-theme.ts` to regenerate `src/tokens.css`, `src/brand/palette.ts`, and `apps/web-site/public/r/boop-theme.json` — all three are generated files and a hand edit is drift. The palette contrast contract is `bun test src`: a change that pushes a pair under its WCAG target fails the suite. The contract is [styleguide.md](./design/styleguide.md) revision 4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Add a Tailwind class to a shared primitive | `packages/ui` reaches each app through `node_modules`, and Tailwind v4 ignores gitignored paths — so a class used only inside the shared package emits no CSS and the app renders unstyled, with no build error. The `@source` directives in `packages/ui/src/tokens.css` and each app's `src/app/globals.css` are what prevent that. `cd packages/ui && bun scripts/check-theme.ts` compiles each app's stylesheet for real and asserts a probe class from the package reaches the output; the `theme-drift` workflow runs it on every PR.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Run the design gates                       | Three repo-owned gates guard rendered and source-level design contracts. `pnpm test:e2e` runs axe-core over the explicit route list in `e2e-codecept/axe_helper.js` in both themes, using the suite's own dev server and mock receiver; a new route joins `AXE_ROUTES` only once it is green in both themes. `cd packages/ui && bun scripts/check-source.ts` scans every app's `src` tree via `scripts/inventory.ts` for native `<select>`, emoji/em dash, and raw `px`/hex in style objects, with `// boop-allow-source-lint: <rule>` as the per-line escape hatch and a shrink-only baseline for pre-existing findings; `theme-drift.yaml` runs it beside `check-theme.ts`. `bun test src` asserts the palette contrast contract, including the success foreground and the sidebar block in both themes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Per-repo concurrency under `BOOP_ORCHESTRATOR_DBOS=1` is set by
`workflow.ReviewOptions` from `BOOP_REPO_MODE`: 1 in shared mode (the
code default, matching the per-repo Lease) and
`workflow.ReviewPartitionConcurrency` (10) in isolated mode on
`{tenant_id}/{owner}/{repo}`. Raising it past 1 requires isolated
working trees, so `apps/k8s/base/config.yaml` sets
`BOOP_REPO_MODE=isolated`; each tenant's `max_concurrent_reviews` still
bounds its total in-flight reviews.

For a new Go/TS contract mirror, start with
[Shared Go and TS contract fixtures](#shared-go-and-ts-contract-fixtures).

Execution event changes cross `apps/runner/src/lib/run_events.ts`, the receiver's
`run_events` store and handlers, `apps/api/openapi.yaml`, and both consoles.
Regenerate the Go and TypeScript API types after changing the schema. Run the
runner tests, receiver tests, API drift checks, and affected web checks.

## See also

- [architecture.md](./architecture.md) — system flow.
- [deployment.md](./deployment.md) — how it ships.
- [secrets.md](./secrets.md) — credentials.
