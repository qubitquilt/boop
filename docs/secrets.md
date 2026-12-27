# Secrets

Credentials Boop needs and where they live. See also
[deployment.md](./deployment.md), [receiver.md](./receiver.md#configuration).

## Inventory

| Secret               | Format                                                             | Where stored                                                                                           | Where consumed                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhook-secret`     | opaque string                                                      | OpenBao `secret/dev-tools/boop`                                                                        | Receiver (legacy-path HMAC verify + migration-window fallback) + GitHub App config. There is one platform App; what is per-tenant is the installation id on the tenant row.                                                                                                                                                                                                                    |
| `app-id`             | integer                                                            | OpenBao `secret/dev-tools/boop`                                                                        | Receiver (env `GITHUB_APP_ID`)                                                                                                                                                                                                                                                                                                                                                                 |
| `installation-id`    | integer                                                            | OpenBao `secret/dev-tools/boop`                                                                        | Nothing consumes it from the Secret today. The review Job no longer receives `GITHUB_APP_INSTALLATION_ID` (BOOP-564); the receiver mints a narrowed installation token per Job from the tenant's installation id (from the webhook delivery / tenant row).                                                                                                                                     |
| `private-key`        | PEM (PKCS#1 RSA)                                                   | OpenBao `secret/dev-tools/boop`                                                                        | Receiver only (env `GITHUB_APP_PRIVATE_KEY`). Never mounted into a runner Job (BOOP-564): the receiver mints a narrowed per-Job installation token instead, mounted as a 0400 file at `/secrets/github-token`.                                                                                                                                                                                 |
| `openrouter-api-key` | opaque string                                                      | OpenBao `secret/dev-tools/boop`                                                                        | Runner (mounted 0400 file, env `BOOP_OPENROUTER_API_KEY_PATH`)                                                                                                                                                                                                                                                                                                                                 |
| `opencode-api-key`   | opaque string                                                      | OpenBao `secret/dev-tools/boop` (optional)                                                             | Runner (env `OPENCODE_API_KEY`, `optional: true` on the Job) only when `BOOP_LLM_PROVIDER=opencode`. Adding it means the four-place ritual: Job env, ExternalSecret, OpenBao key, this table.                                                                                                                                                                                                  |
| `runner-token`       | opaque string (32-byte hex recommended)                            | OpenBao `secret/dev-tools/boop`                                                                        | **REMOVED (BOOP-144): the receiver no longer reads `RUNNER_TOKEN`** — rerun moved behind the platform-admin session middlewares, the env read is gone, and this row survives as a deprecation note until the ExternalSecret side (homelab-infra) stops exporting the key. Anything still setting it is ignored. The old `BOOP_DASHBOARD_TOKEN` receiver alias went away with the Go dashboard. |
| `boop-db-url`        | Postgres DSN (`postgres://user:pass@host:5432/db?sslmode=disable`) | OpenBao → `boop-secrets` key `boop-db-url` (BOOP-47)                                                   | The receiver's data layer (`BOOP_DATABASE_URL`) and the DBOS durable orchestrator (`BOOP_DBOS_SYSTEM_DATABASE_URL`, BOOP-530 — no new secret). The init container probes it before boot; the in-cluster option is `chart/boop-db`. Rotate with a Postgres-side credential change + receiver restart.                                                                                           |
| `job-token-secret`   | opaque string (32-byte hex recommended)                            | OpenBao `secret/dev-tools/boop` → `boop-secrets` key `BOOP_JOB_TOKEN_SECRET` (deployment.yaml:182-187) | Receiver mints per-Job HMAC tokens from it; those tokens gate every runner instrumentation POST.                                                                                                                                                                                                                                                                                               |

The GitHub App login (`BoopPr[bot]`) is **not** a secret; it is
hard-coded in the receiver Deployment as `BOT_LOGIN`.

The runner POST endpoints no longer use `RUNNER_TOKEN` directly.
The receiver mints a per-Job HMAC token from `BOOP_JOB_TOKEN_SECRET`,
scoped to `BOOP_JOB_NAME` and expiring at the Job's
`activeDeadlineSeconds` + grace; the runner carries it as
`BOOP_DASHBOARD_TOKEN` in the Job env (the per-Job token's env name on the runner side; the receiver-side alias is gone since BOOP-45). Generate both secrets once
with `openssl rand -hex 32` and store them alongside the other
credentials.

## OpenBao wiring

The credentials live in a single OpenBao path: `secret/dev-tools/boop`.
The keys above are the OpenBao keys (not the K8s Secret keys). The K8s
Secret `boop-secrets` is populated from OpenBao via a `ClusterSecretStore`
(an External Secrets Operator pattern) and then referenced by the
Deployment and Job template.

```
OpenBao path: secret/dev-tools/boop
  ├─ webhook-secret         → K8s Secret key WEBHOOK_SECRET
  ├─ app-id                 → K8s Secret key GITHUB_APP_ID
  ├─ installation-id        → K8s Secret key GITHUB_APP_INSTALLATION_ID (legacy; nothing wires it today)
  ├─ private-key            → K8s Secret key GITHUB_APP_PRIVATE_KEY
  ├─ openrouter-api-key     → K8s Secret key OPENROUTER_API_KEY (runner Job only)
  ├─ opencode-api-key       → K8s Secret key OPENCODE_API_KEY (optional; BOOP_LLM_PROVIDER=opencode)
  ├─ runner-token           → K8s Secret key RUNNER_TOKEN (REMOVED by BOOP-144; receiver ignores it — coordinate removal with homelab-infra)
  └─ job-token-secret       → K8s Secret key BOOP_JOB_TOKEN_SECRET
```

### Boot-required env the manifests must supply

The receiver exits(1) at boot without these (main.go:202-216):

- `BOOP_JOB_TOKEN_SECRET` — wired: `boop-secrets` key of the same
  name (deployment.yaml:182-187).
- `BOOP_SESSION_JWT_SECRET` — HS256 secret for session JWTs
  (BOOP-23/BOOP-24). Wired: `boop-secrets` key of the same
  name (deployment.yaml) and the ExternalSecret in the cluster repo
  (homelab-infra `apps/dev-tools/boop`), populated from the
  `session-jwt-secret` OpenBao key.
- `BOOP_PLATFORM_ADMIN_IDS` — comma-separated GitHub user IDs;
  unset = `/api/admin/*` 403s every caller (warned at boot).

### Admin SSO surface (BOOP-36, BOOP-87)

The platform-admin sign-in flow adds one secret of its own and
reuses two the receiver already reads. It follows the same OpenBao →
ESO → `boop-secrets` path as the session secret:

- `BOOP_ADMIN_SESSION_JWT_SECRET` — HS256 secret for the
  `boop_admin_session` cookie. Deliberately a DIFFERENT key
  from `BOOP_SESSION_JWT_SECRET`: rotating the tenant-session
  secret must not log platform admins out, and an admin token
  minted under one secret verifies nowhere near the other
  surface. Set it alone and the admin API gate works (the
  `RequireSession` fallback); the login route additionally
  needs the GitHub credentials below.
- `BOOP_PLATFORM_OAUTH_CLIENT_ID` +
  `BOOP_PLATFORM_OAUTH_CLIENT_SECRET` — the BoopPr GitHub
  App's OAuth credentials (Secret keys `PLATFORM_OAUTH_*` on
  the OpenBao path). The same pair the free-signup install
  flow stamps onto newly onboarded tenants. **BOOP-87** moved
  the admin flow onto GitHub OAuth, so these are what
  `/auth/admin/login` uses; there is no IdP and no
  OIDC IdP block any more. GitHub is not an OIDC
  issuer (`github.com/.well-known/openid-configuration` is a 404) and its response carries no `id_token`, so the previous
  go-oidc path could never have run against it.
- `BOOP_ADMIN_UI_URL` — the admin console origin
  (`https://admin.booppr.com`). Plain env, not a secret. Two
  things derive from it: the post-login landing
  (`<base>/tenants`) and the admin OAuth `redirect_uri`
  (`<base>/auth/callback`). It must **not** be set to
  `PUBLIC_API_URL` (the tenant origin) — that would send
  GitHub's callback to `app.booppr.com`. Empty falls back to
  the request's own host, which is correct behind the
  same-origin proxy.

| Var                                 | Secret?              | Unset behaviour                                                                                          |
| ----------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------- |
| `BOOP_ADMIN_SESSION_JWT_SECRET`     | yes (`boop-secrets`) | Admin SSO disabled entirely; `/api/admin/*` does not boot its gate.                                      |
| `BOOP_PLATFORM_OAUTH_CLIENT_ID`     | no (public)          | `/auth/admin/login` and `/auth/admin/callback` 503; the signup install path acks 503 and GitHub retries. |
| `BOOP_PLATFORM_OAUTH_CLIENT_SECRET` | yes (`boop-secrets`) | Same as above.                                                                                           |
| `BOOP_ADMIN_UI_URL`                 | no                   | Landing and admin `redirect_uri` fall back to the request host.                                          |

**Registered GitHub App callback URLs (BOOP-85).** Two, and no
others. Wildcard matching is **off** on both — GitHub's own warning
is that a wildcard "allows an attacker to send authorization codes to
any subdomain or subdirectory", and an authorization code is a
single-use credential the callback trades for an access token.

| Surface                            | Callback URL                                   |
| ---------------------------------- | ---------------------------------------------- |
| Tenant console (`app.booppr.com`)  | `https://app.booppr.com/auth/callback`         |
| Admin console (`admin.booppr.com`) | `https://admin.booppr.com/auth/admin/callback` |

The tenant callback is **static** (BOOP-86): the slug rides the
`boop_oauth_tenant` cookie instead of the path, so a tenant onboarded
after this change signs in with no new registration. The old
`https://app.booppr.com/auth/tenant/<slug>/callback` is removed.

GitHub also documents that "apps that had a single callback URL
enabled prior to August 3, 2026 have wildcard matching enabled for
that callback URL". If the BoopPr App predates that date its former
tenant callback may have had wildcards on, which would have let
`https://app.booppr.com/<anything>` receive codes. Disabling it is
safe — the tenant callback was always exactly
`https://app.booppr.com/auth/tenant/<slug>/callback` — and is a
follow-up if you want it separated from BOOP-85.

**Admission is GitHub org ownership.** The callback calls
`GET /orgs/qubitquilt/memberships/{user}` on the caller's own access
token and requires `role == "admin"`. Nothing reads the
`platform_admins` table for login any more, and there is no row to
seed. The table still backs the BOOP-44 settings UI
(`GET/POST/DELETE /api/admin/settings/admins`, audited `admin.grant`
/ `admin.revoke`); whether to delete it or keep it as an explicit
deny-list is tracked separately.

Precedence note (BOOP-36 D2, unchanged): `BOOP_PLATFORM_ADMIN_IDS`
stays the claim-stamp source for the tenant `boop_session` JWTs,
which is a different surface from the admin cookie's
`platform_admin` claim (stamped unconditionally by
`MintAdminSession`). The rotation-status page (GET
`/api/admin/settings/secret-rotation`, BOOP-44 D8) reports each
platform secret as a SHA-256-prefix fingerprint — never a secret byte
— with `last_rotated` null where the source cannot know: env-stamped
values have no birthday, and the rotation runbooks below are the
operator record.

### Optional surface

| Var                                                                                          | Source                                                 | Purpose                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOP_KMS_PROVIDER`                                                                          | env                                                    | `noop` (dev/CI, plaintext) or `openbao-transit` (AEAD via OpenBao; see [KMS](#kms)).                                                                                        |
| `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`                                                    | `rustfs-admin` Secret (optional refs, deployment.yaml) | Presign refuses (503) until both are set.                                                                                                                                   |
| `RUSTFS_ENDPOINT` / `RUSTFS_BUCKET` / `RUSTFS_BUCKET_RETENTION_DAYS`                         | `rustfs-config` ConfigMap / env                        | Artifact store coordinates.                                                                                                                                                 |
| `PUBLIC_API_URL`                                                                             | deployment.yaml                                        | Tenant public origin (`https://app.booppr.com`); unset = in-cluster only. Also the source of the tenant OAuth `redirect_uri` (`<base>/auth/callback`).                      |
| `BOOP_ADMIN_UI_URL`                                                                          | deployment.yaml                                        | Admin console origin (`https://admin.booppr.com`). The admin login landing and its `redirect_uri` derive from it — **not** from `PUBLIC_API_URL`.                           |
| `BOOP_HOMELAB_TENANT_ID` (+ `_INSTALLATION_ID`, `_DISPLAY_NAME`, `_PLAN`, `_PRIORITY_CLASS`) | env                                                    | Homelab tenant seed on a fresh DB; skipped when unset.                                                                                                                      |
| `BOOP_KEEP_LEGACY_WEBHOOK_SECRET`                                                            | env                                                    | `=1` keeps the `WEBHOOK_SECRET` fallback for unknown tenants during the migration window.                                                                                   |
| `OPENROUTER_HTTP_REFERER` / `OPENROUTER_APP_TITLE` / `OPENROUTER_APP_CATEGORIES`             | `boop-config` ConfigMap                                | Forwarded to runner Jobs for OpenRouter attribution headers.                                                                                                                |
| `BOOP_ORCHESTRATOR_DBOS`                                                                     | deployment.yaml                                        | Durable orchestrator platform switch (BOOP-523 / BOOP-530). Not a secret; ships `"0"` (off). Set `"1"` to enable DBOS orchestration.                                        |
| `BOOP_DBOS_SYSTEM_DATABASE_URL`                                                              | `boop-secrets` key `boop-db-url` (reused)              | DBOS system database DSN. **No new secret** — reuses `boop-db-url` (no new OpenBao key or ExternalSecret entry). Must point to the receiver's own database (`dbos` schema). |
| `BOOP_DBOS_APPLICATION_NAME`                                                                 | deployment.yaml                                        | Application name recorded in `dbos.workflow_status` (`"boop-receiver"`). Not a secret.                                                                                      |
| `BOOP_DBOS_APPLICATION_VERSION`                                                              | deployment.yaml                                        | Pinned DBOS application version (`"phase1"`). Not a secret. **Must stay identical across all replicas** — changing it strands workflows parked under the previous version.  |

### Updating a secret

> **Prefer `bao kv patch` over `bao kv put`.** `kv put` replaces the
> entire data map — any key you omit is gone from the new version.
> `kv patch` is a read-modify-write that merges the given keys and
> leaves the rest intact. KV v2 keeps prior versions either way
> (`bao kv rollback -version=<n> <path>` recovers), but the patch
> form avoids needing it.

```
# Via the OpenBao CLI — merges; existing keys not listed are kept
bao kv patch secret/dev-tools/boop \
    openrouter-api-key=...

# External Secrets Operator resyncs the K8s Secret on its poll interval
# (or via a manual annotation: kubectl annotate externalsecret boop-secrets -n dev-tools force-sync=$(date +%s))
```

A receiver restart is not required for credential rotation; the receiver
reads the env at startup. The next pod (after a normal rollout) picks up
the new values.

## GitHub App setup walkthrough

If you are creating a new App (or rotating the existing one's key):

1. **Create the App** in the org settings → Developer settings → GitHub
   Apps → New GitHub App.
2. **Name:** `BoopPr`. **Homepage URL:** whatever (it is not linked
   from the bot's PR footer). **Webhook URL:** per-tenant —
   `https://hooks.booppr.com/webhook/<slug>` (the receiver's
   IngressRoute controller creates the matching CR; see
   [deployment.md](./deployment.md#github-app-setup)). **Webhook
   secret:** a fresh 32-byte hex string. This is stored KMS-encrypted
   on the tenant row (`tenants.webhook_secret_enc`), not as
   `webhook-secret` in OpenBao — the OpenBao key backs the legacy
   path only.
3. **Permissions:** as listed in [deployment.md](./deployment.md#github-app-setup).
   **Member permissions (OAuth scopes): leave all unchecked.**
   The admin sign-in flow (BOOP-87) requests no OAuth
   scope (GitHub Apps take no `scope` param), but it does need one
   **organization** permission, under Permissions →
   Organization permissions:

   | Organization permission | Access        | Why                                                                                                               |
   | ----------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------- |
   | `Members`               | **Read-only** | `GET /orgs/{org}/memberships/{user}` reads one user's org role, and that read is the whole admin admission check. |

   `Metadata: read-only` is always granted and is the only
   permission the OAuth _leg_ relies on — `GET /user` needs
   nothing else.

   Without `Members: read` the callback gets `403 Resource not
accessible by integration` from GitHub and the admin
   sign-in answers **502**. That is
   [issue #371](https://github.com/qubitquilt/boop/issues/371):
   an earlier revision of this guide claimed no grant was
   needed, and that claim is why the App shipped without it.

   The grant lives on the **installation**, not only on the
   App. After adding the permission to the App you must
   re-open its installation on `qubitquilt` and accept the new
   permission, or the running installation keeps the old set
   and the 502 persists.

   Tenants see the `Members` prompt on their own install too.
   That is the cost of org-ownership admission, and BOOP-87
   takes it deliberately.

4. **Subscribe to events:** `Pull request`, `Issue comment`,
   `Installation`, `Installation repositories`.
5. **Setup URL** (post-install redirect). Under Settings → General →
   Setup URL, set:

   ```
   https://app.booppr.com/signup/done
   ```

   GitHub appends `?installation_id=<n>&setup_action=install` and
   redirects there after the install completes; the page polls
   `GET /api/signup/status` until the tenant row lands, then offers
   `/auth/tenant/<slug>/login`. The path is `/signup/done` — the
   design doc's `/signup/provisioning` was never built.

   Set it. Since BOOP-114 every install provisions a tenant row
   (deactivated until an operator resumes it), so the
   `/signup/done` landing always has somewhere to go — a blank
   Setup URL would drop the installer on GitHub's generic
   "you're all set" screen with no link back.

   **Do not enable "Redirect on update"** unless a ticket
   decides otherwise. It also fires when an installation adds
   or removes a repo — an action the settings UI handles
   in-session — so it would bounce someone out of the app they
   just configured into a "Setting up your Boop…" polling
   page. Left off.

   GitHub's docs warn that `installation_id` is not proof of
   identity and recommend minting a user token for the
   installer to verify the installation belongs to them. We do
   not, on purpose: `GET /api/signup/status` only resolves an
   id to a tenant slug, which is already public, and the caller
   still has to pass the tenant OAuth membership check before
   any session exists. See the comment in
   `internal/webhook/signup_status.go` for why the endpoint
   must never become one that grants access on the strength of
   the query param.

6. **Callback URLs** (BOOP-85). Under Settings → General → Callback
   URLs, register exactly these two, with wildcard matching **off**
   on both:

   - `https://app.booppr.com/auth/callback` (tenant console)
   - `https://admin.booppr.com/auth/admin/callback` (admin console)

   No others. Do not register a per-tenant callback: the tenant
   callback is static (BOOP-86) — the slug travels in a cookie — so
   one URL serves every tenant. If the App predates 2026-08-03, its
   old single callback may still have wildcard matching enabled;
   turn it off.

7. **Generate a client secret.** This is the `client_secret` for the
   OAuth flow. Store it on the OpenBao path as
   `PLATFORM_OAUTH_CLIENT_SECRET`, which the ExternalSecret maps to
   the `boop-secrets` key the receiver Deployment reads as
   `BOOP_PLATFORM_OAUTH_CLIENT_SECRET`. The client id is public and
   rides the same Secret as `PLATFORM_OAUTH_CLIENT_ID`. Both drive
   the signup install path and, since BOOP-87, the admin sign-in
   flow. Rotating this secret invalidates in-flight OAuth codes
   (they live 10 minutes) but no session cookie.
8. **Create.** Capture the App ID — it becomes `app-id` (and the
   tenant row's `github_app_id`).
9. **Generate a private key.** Download the `.pem`. That is the
   `private-key` value in OpenBao.
10. **Install the App** on the tenant's org. The install event
    onboards the tenant (BOOP-23); the `installation-id` OpenBao key
    is legacy and nothing consumes it from the Secret today.

After installation, the App is ready to receive webhooks. Test by
opening a PR in any `qubitquilt` repo.

## The platform App's permission ceiling (BOOP-564)

There is **one** platform GitHub App; what is per-tenant is the
installation id on the tenant row. A narrowed installation token
cannot exceed the permissions the App holds on the installation, so
the App's own permission set is the ceiling for every tenant and
every runner profile. Current ceiling (the set every installation
accepts today):

| Permission      | Access       | Who asks for it                                              |
| --------------- | ------------ | ------------------------------------------------------------ |
| `Pull requests` | read & write | review/inline comments, thread resolution, the fix push's PR |
| `Issues`        | read & write | the status thread is an issue comment                        |
| `Contents`      | read & write | clone, and the `review-autofix` profile's fix push           |
| `Reactions`     | read & write | the receiver's 👀 ack on a comment-triggered review (#1139)  |
| `Metadata`      | read         | always granted                                               |
| `Members` (org) | read         | the BOOP-87 admin admission check                            |

The two Job profiles narrow **below** this ceiling: `review` gets
`contents: read` plus the read/write pair above; `review-autofix`
gets the same with `contents: write`. Neither can exceed what the
App holds. `Reactions` is in neither profile — the ack is
receiver-side only; see
[operations.md](./operations.md#comment-trigger-ack-reaction-boop-170).

**Adding a permission to the App is a fleet-wide change.** There is
no per-tenant App and no second App to widen for one tenant: any new
permission (for example a coding profile's extra grants) means
editing the one platform App, and every installation on the platform
**re-accepts** the permission before the new tokens can use it. That
re-acceptance is the cost model for every profile above `review-autofix`:
budget for it explicitly, do not route around it by creating another
App, and record the new ceiling in this section when it lands.

## Local dev: no OpenBao required

When running the receiver locally (`make run` in `apps/receiver`), the
credentials come from the local shell, not OpenBao:

```
export WEBHOOK_SECRET=$(openssl rand -hex 32)
export GITHUB_APP_ID=...
export GITHUB_APP_PRIVATE_KEY="$(cat /path/to/key.pem)"
export BOOP_JOB_TOKEN_SECRET=$(openssl rand -hex 32)
export BOOP_SESSION_JWT_SECRET=$(openssl rand -hex 32)
export KUBECONFIG=~/.kube/config
```

The receiver does not care where the values came from; only that they
are set and that the `GITHUB_APP_PRIVATE_KEY` parses as PKCS#1 RSA.

For end-to-end webhook testing, use
[smee.io](https://smee.io/) to forward a public URL to your local
receiver and point the GitHub App's webhook at the smee URL.

## Token lifetimes

| Token                          | TTL                                            | Where minted                                                                                      | Where used                                                                                                       |
| ------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| GitHub App JWT                 | 10 min                                         | Receiver (Go, `appJWT`), Runner (Node, `jwt.sign`)                                                | App API (mint installation token)                                                                                |
| GitHub installation token      | 1 h                                            | GitHub `/app/installations/{id}/access_tokens`                                                    | All Octokit calls in receiver (full scope) and runner (narrowed per-Job tokens minted by the receiver at submit) |
| Per-Job `BOOP_DASHBOARD_TOKEN` | `activeDeadlineSeconds` (30 min) + 5 min grace | Receiver (`mintJobToken`, HMAC over `jobName\|deadline`)                                          | Runner instrumentation POSTs, presign trio                                                                       |
| Session JWT (`boop_session`)   | 24 h                                           | Receiver (`auth/session.go:54`), minted by the OAuth callback and the `installation created` flow | Web UI browser session; refresh-on-use <6h remaining                                                             |

The receiver caches its own installation token in-memory until (expiry −
5 min). The runner does not mint: the receiver mints a narrowed per-Job
token at submit time (the profile's `token_permissions` and
`repository_scope`), writes it into a per-Job Secret
`<job-name>-github-token` with an `ownerReference` (reaped with the Job
by TTLSecondsAfterFinished), and mounts it as a 0400 file at
`/secrets/github-token`. No token value rides the Job spec; the
runner holds no App credential. The effective `activeDeadlineSeconds`
— tenant override included — is capped at 3300s, below the one-hour
TTL. No cross-pod sharing; no persistent storage.

The OpenRouter API key is a long-lived secret in OpenBao; it is read by
the runner from `boop-secrets` and passed straight through to the model
provider. OpenRouter does its own rate limiting and per-key accounting.

## CI cache server (BOOP-347)

The cache server in `ci-cache` (homelab-infra) deliberately introduces
**no static credential**:

- Runner authenticity is enforced by the GitHub-issued OIDC token every
  cache request carries; the server verifies it against
  `token.actions.githubusercontent.com`'s JWKS per request
  (`SKIP_TOKEN_VALIDATION` stays unset). The tokens are minutes-lived
  and minted per job, so there is nothing to rotate.
- `MANAGEMENT_API_KEY` is unset, which disables the management API —
  GC runs inside the server process, so nothing needs it. If a
  management key is ever added, it lands in all four places
  (Deployment env, ExternalSecret, OpenBao, this table).

**Supply-chain surfaces to keep in mind when touching CI:**

- The ARC runners run the falcondev fork of the official Actions runner
  (`ghcr.io/falcondev-oss/actions-runner`) — a third-party-built
  binary that executes untrusted PR code. It is digest-pinned in the
  three scale-set manifests (`homelab-infra`: `apps/dev-tools/github-runner/overlays/pugquilt/*-runner-scale-set.yaml` — replica/max-count knobs for the `boop-runner-set` that serializes CI), and homelab-infra's `bump-fork-runner`
  workflow greps `Runner.Worker.dll` for the
  `CUSTOM_ACTIONS_RESULTS_URL` patch marker before opening a bump PR
  (upstream #265 shipped releases where the patch was missing and
  nothing failed). The cache-server image is digest-pinned the same
  way.
- The cache payload store is shared across all three runner tenants
  (boop, qubit-quilt, family-picnic); treat entries as untrusted data,
  which the server's design already assumes — restores are keyed to
  the repo scope minted from the runner's OIDC token.

## Rotation

| Secret                      | Rotation cadence                                  | Procedure                                                                                                                  |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `webhook-secret`            | on suspicion of leak                              | OpenBao update + GitHub App webhook config update. Re-deliveries during the gap will fail HMAC verify and return 401.      |
| `app-id`, `installation-id` | on App migration                                  | Generate new App; treat as a new install. There is no rotation in place — these are stable per App.                        |
| `private-key`               | on suspicion of leak (yearly recommended)         | Generate new key in App settings; revoke old in App settings; update OpenBao. Old key stops working immediately on revoke. |
| `openrouter-api-key`        | on suspicion of leak; OpenBao key per environment | Generate in OpenRouter dashboard; update OpenBao.                                                                          |

### Per-tenant secrets (BOOP-40)

Tenants can also store their own OpenRouter key. The store keeps it in
the `tenant_secrets` table (kind + `enc` blob + `fingerprint` +
`rotated_at` + `updated_by`); the receiver encrypts with the same KMS
envelope the tenant credentials use, and the GET endpoint returns
fingerprints + stamps only — the bytes never leave the store on a read
path. The tenant settings UI generates rotation suggestions locally and
replaces via `PUT /api/tenants/{id}/secrets/openrouter`; every write
audits `secret.update` (visible on the secrets screen and the audit
log). At submit, rerun, or retrospective time (BOOP-440), the receiver
decrypts the tenant's current key into a per-Job Secret named
`<job-name>-byok` (`createTenantKeySecret`), and the Job mounts it as a
0400 file at
`/secrets/tenant-openrouter-api-key`. The runner reaches it through
`BOOP_OPENROUTER_API_KEY_PATH`, which the receiver repoints at that
mount — the env var is always a pointer, never a value. Before
BOOP-293 the key rode the Job as a plaintext `BOOP_OPENROUTER_API_KEY`
env Value, which is stored unencrypted in etcd and readable by anyone
who can `kubectl get job -o yaml`; the tenant key now has the same
posture as the platform key. A KMS decrypt failure at submit, rerun,
or retrospective time **refuses the submission** rather than silently
downgrading the run to the platform key while the tenant believes BYOK
is active. A webhook can be redelivered, and the on-demand POST answers
500; a retrospective records the submission failure on its row, and the
sampler re-attempts that row (BOOP-442). `UNIQUE (run_id)` still skips
the run for NEW sampling on every later tick, but the retry pass
allows at most three submission attempts in total, at least ten minutes
apart, and only inside the 24h sampling window and the current
`RETRO_REPO_ALLOWLIST`. The row carries `submit_attempts`, and while an
attempt remains, `retry_after`. If a crash leaves the final attempt's outcome
unknown, a later pass checks for its Job without submitting again.
A recorded final failure stays `failed` with `retry_after` NULL and the last
error kept: that is the
operator's signal, readable at
`GET /api/admin/retrospectives?status=failed`.

The Secret is created _after_ the Job so it can carry an
`ownerReference`; the Job's `TTLSecondsAfterFinished` (3600s) means
the garbage collector removes both together, and a review that is
deleted early (the failed-Job replacement path) takes its Secret with
it. A failed Secret create deletes the Job it was for and fails the
submission — otherwise the pod would sit in `ContainerCreating` until
`activeDeadlineSeconds`. A tenant that stored no key gets no Secret,
no extra volume, and the pointer keeps naming the platform file.

The receiver needs `secrets: create` and `secrets: delete` in its own
namespace for this (`apps/k8s/base/role.yaml`). It cannot `list`
Secrets, and cleanup never runs through it.

## CI-only secrets

These live in GitHub Actions repository secrets, not in OpenBao or the
cluster, so they are not part of the `boop-secrets` path:

| Secret           | Where consumed                     | Notes                                                                                                                                                                                                                              |
| ---------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SONAR_TOKEN`    | `.github/workflows/sonarqube.yaml` | SonarQube/SonarCloud analysis token. Rotate in the Sonar console and update the repo secret.                                                                                                                                       |
| `SONAR_HOST_URL` | `.github/workflows/sonarqube.yaml` | Base URL of the SonarQube server (`https://sonarcloud.io` for SonarCloud). The workflow fails before scanning when this is empty. Not secret in the credential sense, but kept alongside the token so the workflow has one source. |
| (none)           | `.github/workflows/release.yaml`   | The release workflow needs no new secret: it runs on the job-scoped `GITHUB_TOKEN` (`contents: write`, `actions: write`). No repository secret, OpenBao key, or ExternalSecret entry is added.                                     |

## KMS

Tenant secrets are stored through an envelope: `boop:v2:` followed by
the provider ciphertext. The receiver seals on every write and opens on
every read; a blob without the envelope is legacy plaintext from the
`noop` era. Tenant model-provider keys (`tenant_provider_profiles`) use
`noop` era. Tenant model-provider keys (`tenant_provider_profiles`) use
the same envelope and never leave the store on a read path. The startup
backfill and the noop boot check cover that column too: a key written
under `noop` is sealed on the next boot with a real provider, and a boot
that would come up as `noop` over sealed profile keys fails like it does
for sealed tenant secrets. Tenant input that already carries the
`boop:v2:` prefix is rejected rather than passed through: `SealTenant`
refuses it, because a stored blob is the only thing allowed to look
sealed. `Seal` itself encrypts on every call, including a value that
happens to begin with `boop:v2:`; sealed-ness is inferred only from the
stored row during the one-time backfill, never from a caller-supplied
value. At submit time the receiver decrypts one profile and writes it to
a per-Job Secret (`provider-config.json` + `provider-key`), mounted at
`/secrets/provider`; the key never enters the Job spec or env values.

Production uses OpenBao Transit:

```yaml
BOOP_KMS_PROVIDER: openbao-transit
BOOP_KMS_TRANSIT_ADDR: https://openbao.openbao.svc:8200
BOOP_KMS_TRANSIT_KEY: boop-tenant
BOOP_KMS_TRANSIT_MOUNT: transit # default
BOOP_KMS_TRANSIT_TOKEN_PATH: /var/run/secrets/boop/kms-token # preferred
# or BOOP_KMS_TRANSIT_TOKEN (the chart injects it from boop-secrets:
# KMS_TRANSIT_TOKEN)
BOOP_KMS_TRANSIT_CA_FILE: /etc/boop/openbao-ca.pem # only for a private CA
```

The transit key must exist before the receiver boots:

```sh
bao write -f transit/keys/boop-tenant type=aes256-gcm96
```

The token needs only `encrypt` and `decrypt` on `transit/keys/boop-tenant`
(plus `read` if you use the key metadata). Store it in OpenBao/External
Secrets like the other receiver secrets; do not put it in a Job spec.

On the first boot with a real provider, the receiver seals any legacy
plaintext rows (`tenants.*_enc`, `tenant_secrets.enc`) before serving.
The backfill is idempotent and safe to re-run; `BOOP_KMS_BACKFILL=0`
skips it. Each write is conditional on the bytes it read, so a receiver
replica starting during a rollout cannot overwrite a newer tenant secret
with its older snapshot; such a row is left for the next boot. A backfill
error stops the boot instead of serving plaintext beside a live key.

`noop` remains the dev/CI provider. It is identity encryption and leaves
secrets readable in Postgres; never run it on a cluster with real tenant
data. `kms.Open` refuses a sealed blob under `noop` and refuses an
unsealed blob under a real provider, so a misconfigured provider fails
loudly instead of downgrading to plaintext. The receiver also refuses to
boot under `noop` when the database already holds sealed rows, because
none of them could be read without the key that sealed them.

Flip the provider with no noop writer running. The base Deployment is
`replicas: 1` on the default RollingUpdate, so an old `noop` pod can keep
writing plaintext after the new pod's backfill finishes; those rows fail
`Open` until the next boot seals them. Roll the cutover with `Recreate`
(or scale the old ReplicaSet to zero first), then restart once after the
`noop` pod is gone so the backfill runs again.

Rotate with `bao write -f transit/keys/boop-tenant/rotate`: OpenBao
retains old key versions and the stored ciphertext names its version, so
existing rows decrypt without a rewrite. Changing the key **name** is a
different operation — keep the old key available until every row has
been re-encrypted.

## Audit

Receiver logs every job creation with `pr`, `sha`, `reason`,
`status_comment_id`, `reaction_comment_id`, `review_number` at INFO
level. There is no separate audit log of token mints. To audit token
mint history, query the GitHub App's installation events in the org
audit log (or the OpenRouter dashboard for LLM calls).

## See also

- [deployment.md](./deployment.md) — how the secrets are wired into
  the cluster.
- [receiver.md](./receiver.md) — what reads them.
- [runner.md](./runner.md#environment) — what reads them in the Job.
